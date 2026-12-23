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
import type { ApprovalGate } from "../../approval/gate.ts";
import type { SSEEventBus } from "../../bus/sse-bus.ts";
import { assertProjectWorkspace } from "../../mastra/workspace/coding-policy.ts";
import type { OpenCodeHealth } from "../client/connection.ts";
import type { ModelRef, OpenCodeClient } from "../client/sdk.ts";
import {
  ensureDirectCloudProviderConfig,
  ensureLocalMLXProviderConfig,
  ensureLocalVlmProviderConfig,
} from "../config/provider-config.ts";
import type { MemoryBridge } from "../session/memory-bridge.ts";
import type { CodingExecutionContext, CodingResult } from "./coding-executor.ts";
import { persistAndCompleteOpenCodeMessage } from "./persist-turn.ts";
import {
  type OpenCodeBaseTurnContext,
  type OpenCodePersistentTurnContext,
  type OpenCodeTurnDispatch,
  runEphemeralOpenCodeDispatch,
  runPersistentOpenCodeTurn,
} from "./turn-runner.ts";

/**
 * Single owner of OpenCode provider-config synchronization state. Replaces the
 * per-provider boolean flags previously scattered across `OpenCodeV2Engine`.
 */
export class OpenCodeProviderSync {
  private readonly syncs = new Map<string, Promise<boolean>>();
  private readonly awaitingIndex = new Set<string>();

  constructor(
    private readonly config: CoreConfig,
    private readonly waitForModel: (model: ModelRef, directory: string) => Promise<void>,
  ) {}

  ensureFor(model: ModelRef, directory: string): Promise<boolean> {
    const key = model.providerID;
    const existing = this.syncs.get(key);
    if (existing) return existing;

    const sync = this.sync(model, directory).then(
      (ok) => {
        if (!ok) this.syncs.delete(key);
        return ok;
      },
      (error) => {
        this.syncs.delete(key);
        throw error;
      },
    );
    this.syncs.set(key, sync);
    return sync;
  }

  private async sync(model: ModelRef, directory: string): Promise<boolean> {
    const key = model.providerID;
    const write =
      key === "mlx-local"
        ? ensureLocalMLXProviderConfig
        : key === "mlx-vlm-local"
          ? ensureLocalVlmProviderConfig
          : ensureDirectCloudProviderConfig;
    // Each provider writes its entire model catalog in one synchronous merge.
    // Keep the pending check across failures, even if the next write is a no-op.
    const ok = await write(this.config, () => this.awaitingIndex.add(key));
    if (
      ok &&
      this.awaitingIndex.has(key) &&
      this.config.OPENCODE_AUTOSTART &&
      !this.config.OPENCODE_SERVER_URL
    ) {
      await this.waitForModel(model, directory);
      this.awaitingIndex.delete(key);
    }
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
  if (!resolved.isLocal) {
    return {
      providerID: resolved.provider === "opencode" ? "opencode-cloud" : "deepseek-direct",
      id: resolved.modelId,
    };
  }
  return resolved.provider === "mlx-vlm"
    ? { providerID: "mlx-vlm-local", id: resolved.modelId }
    : { providerID: "mlx-local", id: resolved.modelId };
}

export interface OpenCodeModelGuardDeps {
  modelRouter: ModelRouter;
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

  return deps.modelRouter.executeWithGuard(resolved, `opencode:mlx:${session.id}`, run, {
    priority: session.mode === "code" ? "interactive-code" : "interactive-chat",
    signal,
  });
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
    const url = opencodeHealth.url ?? config.OPENCODE_SERVER_URL;
    throw new Error(
      `OpenCode Serve is unavailable${url ? ` at ${url}` : ""}${opencodeHealth.error ? ` (${opencodeHealth.error})` : ""}. ` +
        "This delegation requires OpenCode 2.x. Ordinary Code messages use Mastra with bounded lightweight tools only; Matrix does not fall back to a substitute coding engine.",
    );
  }
  const workspacePath = resolveOpenCodeWorkspace(session, config);
  const openCodeModel = toOpenCodeModelSelection(resolved);
  await providerSync.ensureFor(openCodeModel, workspacePath);
  return {
    workspacePath,
    resolved,
    opencodeHealth,
    openCodeModel,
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
