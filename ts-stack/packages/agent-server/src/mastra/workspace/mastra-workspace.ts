import { createHash } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import { createSkill, type InlineSkill } from "@mastra/core/skills";
import {
  detectIsolation,
  LocalFilesystem,
  LocalSandbox,
  Workspace,
  type WorkspaceStatus,
} from "@mastra/core/workspace";
import {
  assertPathInsideRoots,
  type CoreConfig,
  getAllowedWorkspaceRoots,
} from "@matrix-agent/core-infra";
import { codeWorkspaceToolHooks } from "./coding-tools.ts";

export { createSkill, LocalFilesystem, LocalSandbox, Workspace };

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
  inlineSkills?: InlineSkill[];
}

/**
 * Resolve a machine-local temp path for Mastra's generated seatbelt profile.
 *
 * `LocalSandbox` defaults to `<process.cwd()>/.sandbox-profiles`, which pollutes
 * the repository (and can commit absolute developer paths) whenever the server
 * or tests run from the project directory. Keeping the profile under the OS
 * temp directory avoids repo writes while preserving per-workspace isolation.
 */
function resolveSeatbeltProfilePath(basePath: string): string {
  const digest = createHash("sha256")
    .update(
      JSON.stringify({
        basePath,
        isolation: "seatbelt",
        allowNetwork: false,
        denyWritePaths: [join(basePath, ".git")],
      }),
    )
    .digest("hex")
    .slice(0, 12);
  return join(tmpdir(), "matrix-sandbox-profiles", `seatbelt-${digest}.sb`);
}

function resolveSafeBasePath(requested: string | undefined, allowedRoots: string[]): string {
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
function buildDefaultChatSkills(): InlineSkill[] {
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
 *   Controlled edits (`project_edit`) and sandboxed checks (`project_test`) stay as
 *   minimal Matrix-compatible adapters over native `editFileTool`, `writeFileTool`,
 *   and `executeCommandTool` behind Matrix approval & write locks; this preserves
 *   legacy tool ids/schemas without exposing duplicate native write/exec tools.
 */
export class MatrixChatWorkspaceEngine {
  readonly mode = "chat-only" as const;
  private readonly basePath: string;
  private readonly skillPaths: string[];
  private readonly enableSandbox: boolean;
  private readonly workspace: Workspace;
  private readonly inlineSkills: Map<string, InlineSkill>;
  private initPromise?: Promise<void>;

  constructor(deps: MatrixChatWorkspaceDeps = {}) {
    const allowedRoots =
      deps.allowedRoots ??
      (deps.config ? getAllowedWorkspaceRoots(deps.config) : [resolvePath(homedir())]);
    this.basePath = resolveSafeBasePath(deps.basePath, allowedRoots);
    this.skillPaths = deps.skillPaths ?? ["skills", ".agents/skills", ".mastra/skills"];
    const isolation = deps.coding ? detectIsolation() : undefined;
    this.enableSandbox = isolation
      ? isolation.available && isolation.backend !== "none"
      : (deps.enableSandbox ?? true);

    const filesystem = new LocalFilesystem({
      basePath: this.basePath,
      readOnly: false,
    });
    const sandbox = this.enableSandbox
      ? new LocalSandbox({
          workingDirectory: this.basePath,
          ...(isolation
            ? {
                isolation: isolation.backend,
                nativeSandbox: {
                  allowNetwork: false,
                  denyWritePaths: [resolvePath(this.basePath, ".git")],
                  ...(isolation.backend === "seatbelt"
                    ? { seatbeltProfilePath: resolveSeatbeltProfilePath(this.basePath) }
                    : {}),
                },
                timeout: 120000,
              }
            : {}),
        })
      : undefined;

    // Both Chat and Code Mastra Workspaces expose only Matrix-checked read-only
    // native tools. Unrestricted write/edit/delete/apply_patch/execute_command
    // tools stay disabled so the agent cannot bypass ApprovalGate, path guards,
    // or the project write lock through auto-injected Workspace tools.
    this.workspace = new Workspace({
      id: deps.coding ? "matrix-code-" + crypto.randomUUID() : "matrix-chat-workspace",
      tools: {
        enabled: false,
        mastra_workspace_list_files: { enabled: true },
        mastra_workspace_read_file: { enabled: true },
        mastra_workspace_file_stat: { enabled: true },
        hooks: codeWorkspaceToolHooks(this.basePath),
      },
      name: deps.coding ? "Matrix Code Workspace" : "Matrix Chat Workspace",
      filesystem,
      ...(sandbox ? { sandbox } : {}),
      skills: deps.coding ? [] : this.skillPaths,
      autoSync: false,
    });

    this.inlineSkills = new Map<string, InlineSkill>();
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

  registerInlineSkill(skill: InlineSkill): void {
    this.inlineSkills.set(skill.name, skill);
  }

  getInlineSkills(): InlineSkill[] {
    return Array.from(this.inlineSkills.values());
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
 * go through Matrix's `project_edit` and `project_test` adapters over the native
 * Workspace edit/write/execute tools (no duplicate equivalent tools exposed).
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
