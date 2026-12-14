import { homedir } from "node:os";
import { checkedFile } from "./coding-policy.ts";
import { resolve as resolvePath } from "node:path";
import {
  LocalFilesystem,
  LocalSandbox,
  detectIsolation,
  Workspace,
  type WorkspaceStatus,
} from "@mastra/core/workspace";
import { createSkill, type Skill } from "@mastra/core/skills";
import {
  assertPathInsideRoots,
  getAllowedWorkspaceRoots,
  type CoreConfig,
} from "@matrix-agent/core-infra";

export { LocalFilesystem, LocalSandbox, Workspace, createSkill };

export interface ChatWorkspaceSkillSummary {
  name: string;
  description: string;
  source: "inline" | "workspace";
  path?: string;
}

export interface MatrixChatWorkspaceDeps {
  config?: CoreConfig;
  /** Optional explicit workspace root (must lie within `allowedRoots`). */
  basePath?: string;
  /** Allowed workspace roots; defaults to `getAllowedWorkspaceRoots(config)`. */
  allowedRoots?: string[];
  /** Relative skill search paths inside `basePath`. */
  skillPaths?: string[];
  /** Whether to attach `LocalSandbox` for Chat-mode sandboxed execution (default: true). */
  enableSandbox?: boolean;
  coding?: boolean;
  /** Extra inline skills created via `@mastra/core/skills` `createSkill()`. */
  inlineSkills?: Skill[];
}

function resolveSafeBasePath(
  requested: string | undefined,
  allowedRoots: string[],
): string {
  const normalizedRoots = allowedRoots
    .filter((r) => typeof r === "string" && r.trim().length > 0)
    .map((r) => resolvePath(r));

  const fallback = normalizedRoots[0] ?? resolvePath(homedir());
  if (!requested || !requested.trim()) {
    return fallback;
  }

  const candidateAbs = resolvePath(requested.trim());
  if (normalizedRoots.length === 0) {
    return candidateAbs;
  }

  try {
    // Delegates to core-infra's single path guard, which also walks the
    // nearest existing ancestor to reject symlink escapes.
    return assertPathInsideRoots(normalizedRoots, candidateAbs);
  } catch {
    throw new Error(
      `Chat Workspace basePath "${requested}" is outside allowed OMNI_WORKSPACE_ROOTS.`,
    );
  }
}

/**
 * Default inline skills for Chat Mode (`@mastra/core/skills`).
 * Chat uses a shared workspace; Code uses a read-only workspace per turn.
 */
function buildDefaultChatSkills(): Skill[] {
  return [
    createSkill({
      name: "matrix-chat-workspace-assistant",
      description:
        "Safely inspect, search, and summarize local files inside the Chat Mode Mastra Workspace.",
      instructions: [
        "You are operating in Matrix Agent Chat Mode with an attached Mastra Workspace.",
        "Prefer read-only inspection first; summarize findings concisely and cite relative file paths.",
        "Never attempt to access paths outside the configured workspace root or sensitive credentials (.env, *.pem, id_*).",
      ].join("\n"),
    }),
    createSkill({
      name: "matrix-chat-sandbox-runner",
      description:
        "Run quick, bounded verification or data-processing commands in the Chat Mode LocalSandbox.",
      instructions: [
        "Use the Mastra LocalSandbox for lightweight, non-destructive verification or scripting tasks in Chat Mode.",
        "Keep commands short, deterministic, and confined to the workspace directory.",
        "For delegated repository edits, use Code Mode with an explicit @opencode task.",
      ].join("\n"),
    }),
  ];
}

/**
 * Mastra Workspace / Sandbox / Skills wrapper powered by
 * `@mastra/core/workspace` (`Workspace`, `LocalFilesystem`, `LocalSandbox`) and
 * `@mastra/core/skills` (`createSkill`).
 *
 * Architectural boundary:
 * - Chat Mode uses a shared workspace (`coding: false`) with inline + `SKILL.md` skills.
 * - Code Mode uses a per-turn scoped workspace (`coding: true`, via `createCodeWorkspace`)
 *   that exposes only Matrix-checked read-only Mastra Workspace tools
 *   (`mastra_workspace_list_files`, `mastra_workspace_read_file`,
 *   `mastra_workspace_file_stat`) while disabling unrestricted write/shell tools.
 *   Controlled edits (`project_edit`) and sandboxed checks (`project_test`) reuse this
 *   workspace's `LocalFilesystem` and `LocalSandbox` behind Matrix approval & write locks.
 */
export class MatrixChatWorkspaceEngine {
  readonly mode = "chat-only" as const;
  private readonly basePath: string;
  private readonly skillPaths: string[];
  private readonly enableSandbox: boolean;
  private readonly workspace: Workspace;
  private readonly inlineSkills: Map<string, Skill>;
  private initPromise?: Promise<void>;

  constructor(deps: MatrixChatWorkspaceDeps = {}) {
    const allowedRoots =
      deps.allowedRoots ??
      (deps.config ? getAllowedWorkspaceRoots(deps.config) : [resolvePath(homedir())]);
    this.basePath = resolveSafeBasePath(deps.basePath, allowedRoots);
    this.skillPaths = deps.skillPaths ?? ["skills", ".agents/skills", ".mastra/skills"];
    const isolation = deps.coding ? detectIsolation() : undefined;
    this.enableSandbox = isolation ? isolation.available && isolation.backend !== "none" : deps.enableSandbox ?? true;

    const filesystem = new LocalFilesystem({
      basePath: this.basePath,
      readOnly: false,
    });
    const sandbox = this.enableSandbox
      ? new LocalSandbox({
          workingDirectory: this.basePath,
          ...(isolation ? {
            isolation: isolation.backend,
            nativeSandbox: { allowNetwork: false, denyWritePaths: [resolvePath(this.basePath, ".git")] },
            timeout: 120000,
          } : {}),
        })
      : undefined;

    this.workspace = new Workspace({
      id: deps.coding ? "matrix-code-" + crypto.randomUUID() : "matrix-chat-workspace",
      ...(deps.coding ? {
        tools: {
          enabled: false,
          mastra_workspace_list_files: { enabled: true },
          mastra_workspace_read_file: { enabled: true },
          mastra_workspace_file_stat: { enabled: true },
          hooks: {
            beforeToolCall: ({ input }) => {
              const args = input as Record<string, unknown>;
              const path = args.path ?? args.filePath;
              if (typeof path === "string" && path !== ".") checkedFile(this.basePath, path);
            },
          },
        },
      } : {}),
      name: deps.coding ? "Matrix Code Workspace" : "Matrix Chat Workspace",
      filesystem,
      ...(sandbox ? { sandbox } : {}),
      skills: deps.coding ? [] : this.skillPaths,
      autoSync: false,
    });

    this.inlineSkills = new Map<string, Skill>();
    for (const skill of [...buildDefaultChatSkills(), ...(deps.inlineSkills ?? [])]) {
      this.inlineSkills.set(skill.name, skill);
    }
  }

  /** Returns the underlying `@mastra/core/workspace` `Workspace` instance for Chat Mode. */
  getWorkspace(): Workspace {
    return this.workspace;
  }

  getBasePath(): string {
    return this.basePath;
  }

  /** Lazily initializes the Mastra Workspace (`LocalFilesystem` + `LocalSandbox`). */
  async ensureInitialized(): Promise<void> {
    if (this.workspace.status === "ready") return;
    if (!this.initPromise) {
      this.initPromise = this.workspace.init().catch((err) => {
        this.initPromise = undefined;
        throw err;
      });
    }
    await this.initPromise;
  }

  registerInlineSkill(skill: Skill): void {
    this.inlineSkills.set(skill.name, skill);
  }

  getInlineSkills(): Skill[] {
    return Array.from(this.inlineSkills.values());
  }

  /**
   * Lists both built-in `@mastra/core/skills` inline skills and any filesystem
   * `SKILL.md` entries discovered by `Workspace.skills`.
   */
  async listSkills(): Promise<ChatWorkspaceSkillSummary[]> {
    const results: ChatWorkspaceSkillSummary[] = Array.from(this.inlineSkills.values()).map(
      (s) => ({
        name: s.name,
        description: s.description,
        source: "inline" as const,
      }),
    );

    try {
      await this.ensureInitialized();
      const wsSkills = (await this.workspace.skills?.list()) ?? [];
      for (const s of wsSkills) {
        if (!this.inlineSkills.has(s.name)) {
          results.push({
            name: s.name,
            description: s.description,
            source: "workspace" as const,
            ...(s.path ? { path: s.path } : {}),
          });
        }
      }
    } catch {
      // Optional skill directories may not exist yet inside basePath.
    }

    return results;
  }

  /**
   * Builds a prompt addendum listing active Chat-mode inline skills along with
   * their full `instructions` body so `matrixChat` actually follows them.
   */
  buildInlineSkillsPrompt(): string {
    const skills = this.getInlineSkills();
    if (skills.length === 0) return "";
    return [
      "Active Chat Mode Skills (@mastra/core/skills):",
      ...skills.map((s) => {
        const body = s.instructions?.trim();
        return body
          ? `- **${s.name}**: ${s.description}\n  ${body.replace(/\n/g, "\n  ")}`
          : `- **${s.name}**: ${s.description}`;
      }),
    ].join("\n");
  }

  /**
   * If a Chat Mode message starts with `/skill <name>` (produced by the Chat
   * `/skill` quick menu or typed directly), resolves the referenced inline or
   * workspace `SKILL.md` skill and returns a turn-scoped prompt addendum so
   * `matrixChat` explicitly follows that skill's instructions.
   */
  async resolveSkillDirectivePrompt(content: string): Promise<string | null> {
    const match = content.trim().match(/^\/skill\s+([^\s]+)/i);
    if (!match) return null;
    const requestedName = match[1]!;

    const inline =
      this.inlineSkills.get(requestedName) ??
      Array.from(this.inlineSkills.values()).find(
        (s) => s.name.toLowerCase() === requestedName.toLowerCase(),
      );
    if (inline) {
      const body = inline.instructions?.trim();
      return [
        `Explicitly Activated Chat Skill (\`${inline.name}\`):`,
        `Description: ${inline.description}`,
        ...(body ? ["Follow these skill instructions for this turn:", body] : []),
      ].join("\n");
    }

    try {
      await this.ensureInitialized();
      const wsSkill = await this.workspace.skills?.get(requestedName);
      if (wsSkill) {
        const body = wsSkill.instructions?.trim();
        return [
          `Explicitly Activated Chat Skill (\`${wsSkill.name}\`):`,
          `Description: ${wsSkill.description}`,
          ...(body ? ["Follow these skill instructions for this turn:", body] : []),
        ].join("\n");
      }
    } catch {
      // Workspace skill directory may be absent or unreadable.
    }

    return null;
  }

  async destroy(): Promise<void> {
    await this.workspace.destroy().catch(() => {});
  }

  getStatus(): {
    mode: "chat-only";
    engine: "@mastra/core/workspace";
    skillsEngine: "@mastra/core/skills";
    id: string;
    basePath: string;
    status: WorkspaceStatus;
    hasFilesystem: boolean;
    hasSandbox: boolean;
    skillPaths: string[];
    inlineSkillCount: number;
  } {
    return {
      mode: this.mode,
      engine: "@mastra/core/workspace",
      skillsEngine: "@mastra/core/skills",
      id: this.workspace.id,
      basePath: this.basePath,
      status: this.workspace.status,
      hasFilesystem: Boolean(this.workspace.filesystem),
      hasSandbox: Boolean(this.workspace.sandbox),
      skillPaths: [...this.skillPaths],
      inlineSkillCount: this.inlineSkills.size,
    };
  }
}

/**
 * Mastra Workspace built-in read-only tools enabled for Code Mode.
 * All unrestricted write/delete/shell tools remain disabled; controlled mutations
 * go through Matrix's `project_edit` and `project_test` tools.
 */
export const CODE_WORKSPACE_READONLY_TOOLS = [
  "mastra_workspace_list_files",
  "mastra_workspace_read_file",
  "mastra_workspace_file_stat",
] as const;

/**
 * Creates a per-turn scoped Mastra Workspace for Code Mode with read-only
 * Mastra Workspace tools protected by `checkedFile` and an optional isolated
 * `LocalSandbox`.
 */
export function createCodeWorkspace(
  deps: Omit<MatrixChatWorkspaceDeps, "coding">,
): MatrixChatWorkspaceEngine {
  return new MatrixChatWorkspaceEngine({ ...deps, coding: true });
}
