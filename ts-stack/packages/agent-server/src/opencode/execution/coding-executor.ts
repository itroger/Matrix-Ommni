import type { ResolvedModel } from "@matrix-agent/core-infra";
import type { ClientPlatform, ModelTier, Session } from "@matrix-agent/shared-types";

/**
 * A standalone coding task delegated from Mastra to a specialist coding
 * executor (such as OpenCode).
 */
export interface CodingTask {
  /** Unique task identifier used for tracking and explicit cancellation. */
  id: string;
  /** Minimal, self-contained task description without secrets. */
  prompt: string;
  /** Resolved project workspace root for this task. */
  workspacePath: string;
  platform: ClientPlatform;
  modelTier?: ModelTier;
  localModelId?: string;
}

/**
 * Runtime execution context passed alongside a delegated `CodingTask`.
 */
export interface CodingExecutionContext {
  session: Session;
  assistantMessageId: string;
  signal: AbortSignal;
  parentModel: ResolvedModel;
}

/**
 * Normalized outcome returned by a `CodingExecutor` back to Mastra so Mastra
 * can synthesize the final assistant response.
 */
export interface CodingResult {
  ok: boolean;
  interrupted: boolean;
  error?: { type: string; message: string };
  text: string;
  truncated: boolean;
}

/**
 * A standalone OpenCode slash-command task delegated from Mastra into an
 * isolated ephemeral OpenCode session.
 */
export interface CodingCommandTask {
  /** Unique task identifier used for tracking and explicit cancellation. */
  id: string;
  /** OpenCode command name (without leading slash). */
  name: string;
  /** Optional argument text passed to the command. */
  text: string;
  /** Resolved project workspace root for this task. */
  workspacePath: string;
  platform: ClientPlatform;
  modelTier?: ModelTier;
  localModelId?: string;
}

/**
 * A standalone OpenCode skill execution task delegated from Mastra into an
 * isolated ephemeral OpenCode session.
 */
export interface CodingSkillTask {
  /** Unique task identifier used for tracking and explicit cancellation. */
  id: string;
  /** OpenCode skill identifier. */
  skillId: string;
  /** Resolved project workspace root for this task. */
  workspacePath: string;
  platform: ClientPlatform;
  modelTier?: ModelTier;
  localModelId?: string;
}

/**
 * Unified interface for optional specialist coding executors (e.g., OpenCode).
 *
 * Mastra interacts with specialist executors exclusively through this contract;
 * SDK details, ephemeral sessions, provider configs, and event protocols remain
 * encapsulated inside the executor implementation.
 */
export interface CodingExecutor {
  readonly id: string;
  available(): Promise<boolean>;
  execute(task: CodingTask, context: CodingExecutionContext): Promise<CodingResult>;
  executeCommand?(task: CodingCommandTask, context: CodingExecutionContext): Promise<CodingResult>;
  executeSkill?(task: CodingSkillTask, context: CodingExecutionContext): Promise<CodingResult>;
  cancel(taskId: string): Promise<void>;
}
