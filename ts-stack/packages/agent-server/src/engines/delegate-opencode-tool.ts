import { createTool } from "@mastra/core/tools";
import { z } from "zod";
import type { ClientPlatform, ModelTier, Session } from "@matrix-agent/shared-types";
import type { CoreConfig, ResolvedModel } from "@matrix-agent/core-infra";
import type { ApprovalGate } from "../approval/gate.ts";
import { approveProjectAction, withProjectWrite } from "../workspace/coding-policy.ts";
import type { CodingExecutor } from "./coding-executor.ts";
import type { TurnDeadline } from "./turn-deadline.ts";

export const DELEGATE_OPENCODE_TOOL_ID = "delegate_opencode";

/**
 * Heavy coding capabilities that should be routed to OpenCode rather than
 * re-implemented in Matrix's lightweight built-in coding tools.
 */
export const HEAVY_CODING_DELEGATION_CRITERIA = [
  "repo-wide code exploration and semantic indexing",
  "complex cross-file edits and multi-file refactors",
  "cross-language LSP analysis and large-scale renames",
  "long-running autonomous diagnosis and iterative test-fix loops",
] as const;

/**
 * Extracts an explicit `@opencode <task>` request in Code mode.
 * Returns `undefined` outside Code mode or when no explicit directive is present.
 */
export function parseExplicitOpenCodeTask(
  mode: Session["mode"],
  content: string,
): string | undefined {
  return mode === "code"
    ? content.trim().match(/^@opencode\s+([\s\S]+)$/i)?.[1]
    : undefined;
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
}): string {
  if (!options.canDelegate) {
    return "OpenCode delegation unavailable; complete routine work within lightweight local tools and be explicit if a task exceeds their scope.";
  }
  return options.explicitTask
    ? "Use delegate_opencode once for this explicit request."
    : `Propose delegate_opencode for heavy coding work (${HEAVY_CODING_DELEGATION_CRITERIA.join("; ")}). Supply a minimal standalone task without secrets.`;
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

/**
 * Creates the per-turn `delegate_opencode` Mastra tool backed by a
 * `CodingExecutor`. Enforces one delegation request per turn, user approval,
 * project write serialization, and turn deadline suspension.
 */
export function createDelegateOpenCodeTool(options: DelegateOpenCodeToolOptions) {
  let delegationRequested = false;

  return createTool({
    id: DELEGATE_OPENCODE_TOOL_ID,
    description:
      `Delegate one heavy coding task (${HEAVY_CODING_DELEGATION_CRITERIA.join(", ")}) to an independent OpenCode session after approval.`,
    inputSchema: z.object({ task: z.string().trim().min(1).max(8000).optional() }),
    execute: async (args) => {
      const work = options.explicitTask ?? args.task;
      if (!work) return { ok: false, error: "Specify the task" };
      if (delegationRequested) {
        return { ok: false, error: "Already requested delegation this turn" };
      }
      delegationRequested = true;
      options.deadline.suspend();
      try {
        await approveProjectAction(
          options.approvalGate,
          options.session.id,
          options.workspaceRoot,
          DELEGATE_OPENCODE_TOOL_ID,
          { task: work },
          options.signal,
        );
        return await withProjectWrite(options.workspaceRoot, options.signal, () => {
          options.onDelegated?.(options.executor.id);
          return options.executor.execute(
            {
              id: crypto.randomUUID(),
              prompt: work,
              workspacePath: options.workspaceRoot,
              platform: options.platform,
              modelTier: options.modelTier,
              localModelId: options.localModelId,
            },
            {
              session: { ...options.session, workspacePath: options.workspaceRoot },
              assistantMessageId: options.assistantMessageId,
              signal: options.signal,
              parentModel: options.resolvedModel,
            },
          );
        });
      } catch (error) {
        options.signal.throwIfAborted();
        return { ok: false, error: String(error) };
      } finally {
        options.deadline.resume();
      }
    },
  });
}
