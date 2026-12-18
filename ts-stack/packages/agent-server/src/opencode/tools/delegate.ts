import type { ToolsInput } from "@mastra/core/agent";
import { createTool } from "@mastra/core/tools";
import type { CoreConfig, ResolvedModel } from "@matrix-agent/core-infra";
import type { ClientPlatform, ModelTier, Session } from "@matrix-agent/shared-types";
import { z } from "zod";
import type { ApprovalGate } from "../../approval/gate.ts";
import type { TurnDeadline } from "../../engines/turn-deadline.ts";
import { withApprovedProjectWrite } from "../../mastra/workspace/coding-policy.ts";
import { LIGHTWEIGHT_CODING_LIMITS } from "../../mastra/workspace/coding-tools.ts";
import type { CodingExecutor } from "../execution/coding-executor.ts";

export const DELEGATE_OPENCODE_TOOL_ID = "delegate_opencode";
export const OPENCODE_COMMAND_TOOL_ID = "opencode_command";
export const OPENCODE_SKILL_TOOL_ID = "opencode_skill";

/**
 * Heavy coding capabilities that should be routed to OpenCode rather than
 * re-implemented in Matrix's lightweight built-in coding tools.
 */
export const HEAVY_CODING_DELEGATION_CRITERIA = [
  "multi-file refactoring and complex cross-file coding",
  "automatic diagnostics and iterative test-fix loops",
  "repo-wide code exploration and semantic indexing",
  "cross-language LSP analysis and large-scale renames",
] as const;

export const LIGHTWEIGHT_CODING_LIMIT_SUMMARY =
  `Lightweight per-turn limits: at most ${LIGHTWEIGHT_CODING_LIMITS.maxModifiedFilesPerTurn} modified files, ` +
  `${LIGHTWEIGHT_CODING_LIMITS.maxCumulativeEditCharsPerTurn} cumulative changed characters, and ` +
  `${LIGHTWEIGHT_CODING_LIMITS.maxCommandExecutionsPerTurn} verification commands.`;

/**
 * Extracts an explicit `@opencode <task>` request in Code mode.
 * Returns `undefined` outside Code mode or when no explicit directive is present.
 */
export function parseExplicitOpenCodeTask(
  mode: Session["mode"],
  content: string,
): string | undefined {
  return mode === "code" ? content.trim().match(/^@opencode\s+([\s\S]+)$/i)?.[1] : undefined;
}

/**
 * Determines whether the current Code turn is allowed to expose the
 * `delegate_opencode` tool according to `OPENCODE_DELEGATION` (`off` | `manual` | `auto`).
 */
export function canDelegateToOpenCode(options: {
  policy: CoreConfig["OPENCODE_DELEGATION"];
  hasExecutor: boolean;
  hasCodeWorkspace: boolean;
  explicitTask?: string;
}): boolean {
  if (!options.hasExecutor || !options.hasCodeWorkspace || options.policy === "off") {
    return false;
  }
  return Boolean(options.explicitTask || options.policy === "auto");
}

/**
 * Builds the delegation policy instruction snippet for Mastra's Code Agent.
 */
export function buildDelegationInstruction(options: {
  canDelegate: boolean;
  explicitTask?: string;
  policy?: CoreConfig["OPENCODE_DELEGATION"];
  executorAvailable?: boolean;
}): string {
  if (!options.canDelegate) {
    if (
      options.policy === "manual" &&
      !options.explicitTask &&
      options.executorAvailable !== false
    ) {
      return `OpenCode is available only for explicit @opencode requests. Mastra handles intent understanding, task planning, context reading, and tool calls; routine work may use bounded lightweight local tools (${LIGHTWEIGHT_CODING_LIMIT_SUMMARY}) instead of building a replacement coding engine. Ask the user to use an explicit @opencode request for multi-file refactoring, complex coding, automatic diagnostics, or iterative test-fix loops.`;
    }
    if (options.policy === "off") {
      return `OpenCode delegation is disabled. Mastra handles intent understanding, task planning, context reading, and tool calls, with bounded lightweight local tools only (${LIGHTWEIGHT_CODING_LIMIT_SUMMARY}). Multi-file refactoring, complex coding, automatic diagnostics, and iterative test-fix loops are unavailable; state this limitation clearly and do not build or simulate an alternative coding engine.`;
    }
    return `OpenCode is unavailable. Mastra handles intent understanding, task planning, context reading, and tool calls, and can still perform bounded lightweight single-file edits and verification commands (${LIGHTWEIGHT_CODING_LIMIT_SUMMARY}). Multi-file refactoring, complex coding, automatic diagnostics, and iterative test-fix loops are unavailable; state this capability limitation clearly and do not build or simulate an alternative coding engine.`;
  }
  return options.explicitTask
    ? `Mastra handles intent understanding, task planning, context reading, and tool calls. Use delegate_opencode once for this explicit request; OpenCode owns multi-file refactoring, complex coding, automatic diagnostics, and test-fix loops. Supply a minimal standalone task without secrets.`
    : `Mastra handles intent understanding, task planning, context reading, and tool calls. Keep routine local work within bounded lightweight tools (${LIGHTWEIGHT_CODING_LIMIT_SUMMARY}); propose delegate_opencode for heavy coding work (${HEAVY_CODING_DELEGATION_CRITERIA.join("; ")}), or opencode_command / opencode_skill when an OpenCode slash command or skill is requested. Do not build or simulate an alternative coding engine. Supply a minimal standalone task without secrets.`;
}

export interface DelegateOpenCodeToolOptions {
  executor: CodingExecutor;
  approvalGate: ApprovalGate;
  deadline: TurnDeadline;
  signal: AbortSignal;
  session: Session;
  workspaceRoot: string;
  platform: ClientPlatform;
  modelTier: ModelTier;
  localModelId?: string;
  resolvedModel: ResolvedModel;
  assistantMessageId: string;
  explicitTask?: string;
  onDelegated?: (executorId: string) => void;
}

interface DelegationTurnGuard {
  requested: boolean;
}

async function runGuardedOpenCodeTool<TResult>(
  options: DelegateOpenCodeToolOptions,
  guard: DelegationTurnGuard,
  toolId: string,
  approvalArgs: Record<string, unknown>,
  executeTask: () => Promise<TResult>,
): Promise<TResult | { ok: false; error: string }> {
  if (guard.requested) {
    return { ok: false, error: "Already requested delegation this turn" };
  }
  guard.requested = true;
  options.deadline.suspend();
  try {
    return await withApprovedProjectWrite(
      {
        gate: options.approvalGate,
        sessionId: options.session.id,
        root: options.workspaceRoot,
        toolName: toolId,
        args: approvalArgs,
        signal: options.signal,
      },
      () => {
        options.onDelegated?.(options.executor.id);
        return executeTask();
      },
    );
  } catch (error) {
    options.signal.throwIfAborted();
    return { ok: false, error: String(error) };
  } finally {
    options.deadline.resume();
  }
}

function buildExecutionContext(options: DelegateOpenCodeToolOptions) {
  return {
    session: { ...options.session, workspacePath: options.workspaceRoot },
    assistantMessageId: options.assistantMessageId,
    signal: options.signal,
    parentModel: options.resolvedModel,
  };
}

/**
 * Creates the per-turn `delegate_opencode` Mastra tool backed by a
 * `CodingExecutor`. Enforces one delegation request per turn, user approval,
 * project write serialization, and turn deadline suspension.
 */
export function createDelegateOpenCodeTool(
  options: DelegateOpenCodeToolOptions,
  guard: DelegationTurnGuard = { requested: false },
) {
  return createTool({
    id: DELEGATE_OPENCODE_TOOL_ID,
    description: `Delegate one heavy coding task (${HEAVY_CODING_DELEGATION_CRITERIA.join(", ")}) to an independent OpenCode session after approval.`,
    inputSchema: z.object({ task: z.string().trim().min(1).max(8000).optional() }),
    execute: async (args) => {
      const work = options.explicitTask ?? args.task;
      if (!work) return { ok: false, error: "Specify the task" };
      return runGuardedOpenCodeTool(options, guard, DELEGATE_OPENCODE_TOOL_ID, { task: work }, () =>
        options.executor.execute(
          {
            id: crypto.randomUUID(),
            prompt: work,
            workspacePath: options.workspaceRoot,
            platform: options.platform,
            modelTier: options.modelTier,
            localModelId: options.localModelId,
          },
          buildExecutionContext(options),
        ),
      );
    },
  });
}

/**
 * Creates the per-turn `opencode_command` Mastra tool backed by
 * `CodingExecutor.executeCommand`. Runs an OpenCode slash command inside an
 * isolated ephemeral session after approval so Mastra remains the single
 * orchestrator and synthesizes the final response.
 */
export function createOpenCodeCommandTool(
  options: DelegateOpenCodeToolOptions,
  guard: DelegationTurnGuard = { requested: false },
) {
  return createTool({
    id: OPENCODE_COMMAND_TOOL_ID,
    description:
      "Run one OpenCode native slash command (e.g. review, init) in an isolated ephemeral OpenCode session after approval, returning its output to Mastra.",
    inputSchema: z.object({
      name: z.string().trim().min(1).max(120),
      text: z.string().max(4000).optional().default(""),
    }),
    execute: async (args) => {
      if (!options.executor.executeCommand) {
        return { ok: false, error: "Executor does not support OpenCode commands" };
      }
      const commandName = args.name.replace(/^\/+/, "").trim();
      if (!commandName) {
        return { ok: false, error: "Specify a non-empty command name" };
      }
      const commandText = args.text ?? "";
      return runGuardedOpenCodeTool(
        options,
        guard,
        OPENCODE_COMMAND_TOOL_ID,
        { name: commandName, text: commandText },
        () =>
          options.executor.executeCommand!(
            {
              id: crypto.randomUUID(),
              name: commandName,
              text: commandText,
              workspacePath: options.workspaceRoot,
              platform: options.platform,
              modelTier: options.modelTier,
              localModelId: options.localModelId,
            },
            buildExecutionContext(options),
          ),
      );
    },
  });
}

/**
 * Creates the per-turn `opencode_skill` Mastra tool backed by
 * `CodingExecutor.executeSkill`. Runs an OpenCode native skill inside an
 * isolated ephemeral session after approval so Mastra remains the single
 * orchestrator and synthesizes the final response.
 */
export function createOpenCodeSkillTool(
  options: DelegateOpenCodeToolOptions,
  guard: DelegationTurnGuard = { requested: false },
) {
  return createTool({
    id: OPENCODE_SKILL_TOOL_ID,
    description:
      "Execute one OpenCode native skill by skillId in an isolated ephemeral OpenCode session after approval, returning its output to Mastra.",
    inputSchema: z.object({
      skillId: z.string().trim().min(1).max(200),
    }),
    execute: async (args) => {
      if (!options.executor.executeSkill) {
        return { ok: false, error: "Executor does not support OpenCode skills" };
      }
      return runGuardedOpenCodeTool(
        options,
        guard,
        OPENCODE_SKILL_TOOL_ID,
        { skillId: args.skillId },
        () =>
          options.executor.executeSkill!(
            {
              id: crypto.randomUUID(),
              skillId: args.skillId,
              workspacePath: options.workspaceRoot,
              platform: options.platform,
              modelTier: options.modelTier,
              localModelId: options.localModelId,
            },
            buildExecutionContext(options),
          ),
      );
    },
  });
}

/**
 * Builds the per-turn OpenCode delegation toolset exposed to Mastra's Code Agent.
 * All tools share a single per-turn delegation guard so at most one ephemeral
 * OpenCode execution is dispatched per turn.
 */
export function createOpenCodeTools(options: DelegateOpenCodeToolOptions): ToolsInput {
  const guard: DelegationTurnGuard = { requested: false };
  const tools: ToolsInput = {
    [DELEGATE_OPENCODE_TOOL_ID]: createDelegateOpenCodeTool(options, guard),
  };
  if (!options.explicitTask) {
    if (options.executor.executeCommand) {
      tools[OPENCODE_COMMAND_TOOL_ID] = createOpenCodeCommandTool(options, guard);
    }
    if (options.executor.executeSkill) {
      tools[OPENCODE_SKILL_TOOL_ID] = createOpenCodeSkillTool(options, guard);
    }
  }
  return tools;
}
