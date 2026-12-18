import type {
  CoreConfig,
  MatrixPostgresStore,
  ModelRouter,
  ResolvedModel,
} from "@matrix-agent/core-infra";
import type {
  ClientPlatform,
  ModelTier,
  OpenCodeFileReference,
  SendMessageRequest,
  Session,
} from "@matrix-agent/shared-types";
import type { ModelRef, OpenCodeClient } from "@opencode/client";
import type { ApprovalGate } from "../approval/gate.ts";
import type { MemoryBridge } from "../bridge/memory-bridge.ts";
import type { SSEEventBus } from "../bus/sse-bus.ts";
import { persistAndCompleteOpenCodeMessage } from "../mastra/adapters/message-adapter.ts";
import { assertProjectWorkspace } from "../mastra/workspace/coding-policy.ts";
import type { LocalMlxModelManager, LocalMlxVlmManager } from "../mlx/model-manager.ts";
import type { CodingExecutionContext, CodingResult } from "./coding-executor.ts";
import type { OpenCodeHealth } from "./opencode-connection.ts";
import {
  ensureDirectCloudProviderConfig,
  ensureLocalMLXProviderConfig,
  ensureLocalVlmProviderConfig,
} from "./opencode-provider-config.ts";
import {
  type OpenCodeBaseTurnContext,
  type OpenCodePersistentTurnContext,
  type OpenCodeTurnDispatch,
  runEphemeralOpenCodeDispatch,
  runPersistentOpenCodeTurn,
} from "./opencode-turn-runner.ts";

/**
 * Single owner of OpenCode provider-config synchronization state. Replaces the
 * per-provider boolean flags previously scattered across `OpenCodeV2Engine`.
 */
export class OpenCodeProviderSync {
  private cloudSynced = false;
  private mlxSynced = false;
  private vlmSynced = false;

  constructor(private readonly config: CoreConfig) {}

  async ensureFor(resolved: ResolvedModel): Promise<boolean> {
    if (!resolved.isLocal) {
      if (this.cloudSynced) return true;
      const ok = await ensureDirectCloudProviderConfig(this.config);
      if (ok) this.cloudSynced = true;
      return ok;
    }
    if (resolved.provider === "mlx-vlm") {
      if (this.vlmSynced) return true;
      const ok = await ensureLocalVlmProviderConfig(this.config);
      if (ok) this.vlmSynced = true;
      return ok;
    }
    if (this.mlxSynced) return true;
    const ok = await ensureLocalMLXProviderConfig(this.config);
    if (ok) this.mlxSynced = true;
    return ok;
  }
}

/**
 * Resolves the canonical workspace a delegated or persistent OpenCode turn runs
 * in, reusing Matrix's root allowlist + symlink boundary.
 */
export function resolveOpenCodeWorkspace(session: Session, config: CoreConfig): string {
  return assertProjectWorkspace(
    config,
    session.workspacePath || config.OPENCODE_DEFAULT_WORKSPACE || undefined,
  );
}

/** Maps a Matrix resolved model onto OpenCode's provider/model reference. */
export function toOpenCodeModelSelection(resolved: ResolvedModel): ModelRef {
  if (!resolved.isLocal) return { providerID: "deepseek-direct", id: resolved.modelId };
  return resolved.provider === "mlx-vlm"
    ? { providerID: "mlx-vlm-local", id: resolved.modelId }
    : { providerID: "mlx-local", id: resolved.modelId };
}

export interface OpenCodeModelGuardDeps {
  modelRouter: ModelRouter;
  localModels: LocalMlxModelManager;
  vlmModels: LocalMlxVlmManager;
}

/**
 * Shared local-model loading + hardware-queue guard for persistent and
 * ephemeral OpenCode turns. Cloud turns bypass the local guard entirely.
 */
export async function runOpenCodeWithModel<T>(options: {
  deps: OpenCodeModelGuardDeps;
  resolved: ResolvedModel | undefined;
  session: Session;
  modelTier?: ModelTier;
  signal?: AbortSignal;
  run: () => Promise<T>;
}): Promise<T> {
  const { deps, resolved, session, signal, run } = options;
  if (!resolved?.isLocal) return run();

  const ensureLoaded = async () => {
    if (resolved.provider === "mlx-vlm") {
      await deps.vlmModels.ensureLoaded(resolved.modelId, { signal });
    } else {
      await deps.localModels.ensureLoaded(resolved.modelId, { signal });
    }
  };
  return deps.modelRouter.executeWithGuard(
    resolved,
    `opencode:mlx:${session.id}`,
    async () => {
      await ensureLoaded();
      return run();
    },
    {
      priority: session.mode === "code" ? "interactive-code" : "interactive-chat",
      signal,
    },
  );
}

export interface OpenCodeExecutionPreparation {
  workspacePath: string;
  resolved: ResolvedModel;
  opencodeHealth: OpenCodeHealth;
  openCodeModel: ModelRef;
}

export async function prepareOpenCodeExecution(options: {
  config: CoreConfig;
  modelRouter: ModelRouter;
  providerSync: OpenCodeProviderSync;
  checkHealth: () => Promise<OpenCodeHealth>;
  session: Session;
  modelTier?: ModelTier;
  localModelId?: string;
  parentModel?: ResolvedModel;
}): Promise<OpenCodeExecutionPreparation> {
  const { config, modelRouter, providerSync, checkHealth, session } = options;
  const tier = options.modelTier ?? session.modelTier;
  const resolved = options.parentModel ?? modelRouter.resolve(tier, "code", options.localModelId);
  const opencodeHealth = await checkHealth();
  if (!opencodeHealth.ok) {
    throw new Error(
      `OpenCode Serve is unavailable at ${
        opencodeHealth.url ?? config.OPENCODE_SERVER_URL
      }${opencodeHealth.error ? ` (${opencodeHealth.error})` : ""}. ` +
        "This delegation requires OpenCode 2.x. Ordinary Code messages use Mastra with bounded lightweight tools only; Matrix does not fall back to a substitute coding engine.",
    );
  }
  const workspacePath = resolveOpenCodeWorkspace(session, config);
  await providerSync.ensureFor(resolved);
  return {
    workspacePath,
    resolved,
    opencodeHealth,
    openCodeModel: toOpenCodeModelSelection(resolved),
  };
}

export async function buildOpenCodeContextFiles(
  memoryBridge: Pick<MemoryBridge, "getPromptContext">,
  session: Session,
  context?: SendMessageRequest["context"],
  attachments?: SendMessageRequest["attachments"],
): Promise<OpenCodeFileReference[]> {
  const memoryContext = await memoryBridge.getPromptContext(session.id, "code");
  const editorContext = context?.activeFilePath
    ? `[Editor Context] File: ${context.activeFilePath}${
        context.cursorLine ? `:${context.cursorLine}` : ""
      }`
    : "";
  const contextPreamble = [memoryContext, editorContext].filter(Boolean).join("\n\n");
  return [
    ...(contextPreamble
      ? [
          {
            uri: `data:text/markdown;base64,${Buffer.from(contextPreamble, "utf8").toString("base64")}`,
            source: { type: "inline" as const },
            name: "matrix-context.md",
            description: "Matrix memory and editor context",
          },
        ]
      : []),
    ...(attachments ?? []).map((attachment) => ({
      uri: `data:${attachment.mime};base64,${attachment.data}`,
      source: { type: "inline" as const },
      name: attachment.name,
      description: "User attachment",
    })),
  ];
}

export interface OpenCodePersistentTurnDeps {
  config: CoreConfig;
  modelRouter: ModelRouter;
  localModels: LocalMlxModelManager;
  vlmModels: LocalMlxVlmManager;
  store: MatrixPostgresStore;
  bus: SSEEventBus;
  approvalGate: ApprovalGate;
}

/**
 * Runs one persistent OpenCode command/skill turn: official streaming runner,
 * local-model guard, SSE start/part/diff events, and Matrix message persistence.
 */
/**
 * CodingExecutor ephemeral dispatch: runs in an isolated remote session, maps
 * the official turn result to the executor contract, and centralizes output
 * truncation without introducing another wrapper class.
 */
export async function executeOpenCodeEphemeralTask(options: {
  deps: OpenCodePersistentTurnDeps;
  turnContext: OpenCodeBaseTurnContext;
  prepared: OpenCodeExecutionPreparation;
  task: {
    id: string;
    workspacePath: string;
    modelTier?: ModelTier;
    localModelId?: string;
  };
  dispatch: OpenCodeTurnDispatch;
  context: CodingExecutionContext;
  signal: AbortSignal;
  onRemoteSession: (remote: { client: OpenCodeClient; remoteId: string }) => void;
}): Promise<CodingResult> {
  const { deps, prepared, task, context, signal } = options;
  const result = await runOpenCodeWithModel({
    deps,
    resolved: prepared.resolved,
    session: { ...context.session, workspacePath: task.workspacePath },
    modelTier: task.modelTier,
    signal,
    run: () =>
      runEphemeralOpenCodeDispatch(
        options.turnContext,
        context.session,
        prepared.workspacePath,
        options.dispatch,
        context.assistantMessageId,
        prepared.openCodeModel,
        signal,
        (remoteId, client) => options.onRemoteSession({ client, remoteId }),
      ),
  });
  return {
    ok: !result.error && !result.interrupted,
    interrupted: result.interrupted,
    error: result.error,
    text: result.text.slice(0, 16000),
    truncated: result.text.length > 16000,
  };
}

export async function executeOpenCodePersistentTurn(options: {
  deps: OpenCodePersistentTurnDeps;
  turnContext: OpenCodePersistentTurnContext;
  prepared: OpenCodeExecutionPreparation;
  session: Session;
  platform: ClientPlatform;
  modelTier?: ModelTier;
  localModelId?: string;
  dispatch: OpenCodeTurnDispatch;
  assistantMessageId: string;
  signal?: AbortSignal;
  extraMetadata?: Record<string, unknown>;
}): Promise<void> {
  const { deps, prepared, session } = options;
  deps.bus.emit(session.id, "message.started", {
    messageId: options.assistantMessageId,
    engine: "opencode",
    modelId: prepared.resolved.modelId,
  });
  const result = await runOpenCodeWithModel({
    deps,
    resolved: prepared.resolved,
    session,
    modelTier: options.modelTier,
    signal: options.signal,
    run: () =>
      runPersistentOpenCodeTurn(
        options.turnContext,
        session,
        prepared.workspacePath,
        options.dispatch,
        options.assistantMessageId,
        prepared.openCodeModel,
        options.signal,
      ),
  });
  await persistAndCompleteOpenCodeMessage({
    store: deps.store,
    bus: deps.bus,
    session,
    platform: options.platform,
    assistantMessageId: options.assistantMessageId,
    workspacePath: prepared.workspacePath,
    modelId: prepared.resolved.modelId,
    opencodeVersion: prepared.opencodeHealth.version,
    result,
    extraMetadata: options.extraMetadata,
    signal: options.signal,
  });
}
