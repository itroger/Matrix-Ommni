import type { Mastra } from "@mastra/core";
import type { Agent } from "@mastra/core/agent";
import type { CoreConfig, MatrixPostgresStore, ModelRouter } from "@matrix-agent/core-infra";
import type { SendMessageRequest, Session } from "@matrix-agent/shared-types";
import type { ApprovalGate } from "../approval/gate.ts";
import type { SSEEventBus } from "../bus/sse-bus.ts";
import type { QuestionGate } from "../forms/question-gate.ts";
import { persistAndCompleteAssistantMessage } from "../mastra/adapters/message-adapter.ts";
import { generatePupAutoImage } from "../mastra/adapters/pup-auto-image.ts";
import {
  MastraTurnStreamAdapter,
  MatrixToolPartEmitter,
} from "../mastra/adapters/stream-adapter.ts";
import { createMatrixChatAgent, type MatrixChatAgent } from "../mastra/agents/chat-agent.ts";
import { createMatrixCodingAgent } from "../mastra/agents/code-agent.ts";
import { resolveTurnModel } from "../mastra/context/model-config.ts";
import {
  type ChatRequestContextValues,
  normalizeUsage,
  type StructuredOutputUsage,
} from "../mastra/context/turn-context.ts";
import { prepareMastraTurn } from "../mastra/context/turn-preparation.ts";
import type { MatrixEvalsEngine } from "../mastra/evals/mastra-evals.ts";
import type { MatrixMCPHub } from "../mastra/mcp/mastra-mcp.ts";
import type { MatrixMemoryEngine } from "../mastra/memory/mastra-memory.ts";
import type { MatrixAgentNetworkEngine } from "../mastra/network/mastra-network.ts";
import type { MatrixGuardrailsEngine } from "../mastra/processors/mastra-guardrails.ts";
import type { MatrixRagEngine } from "../mastra/rag/mastra-rag.ts";
import { condenseToolResultForModel } from "../mastra/tools/chat-tools.ts";
import { questionHooks } from "../mastra/tools/question-tool.ts";
import type { TurnToolBuildDeps } from "../mastra/tools/turn-tools.ts";
import type { MatrixVoiceEngine } from "../mastra/voice/mastra-voice.ts";
import { projectRoot } from "../mastra/workspace/coding-policy.ts";
import {
  createCodeWorkspace,
  type MatrixChatWorkspaceEngine,
} from "../mastra/workspace/mastra-workspace.ts";
import type { LocalMlxModelManager, LocalMlxVlmManager } from "../mlx/model-manager.ts";
import type { CodingExecutor } from "../opencode/execution/coding-executor.ts";
import {
  canDelegateToOpenCode,
  DELEGATE_OPENCODE_TOOL_ID,
  parseExplicitOpenCodeTask,
} from "../opencode/tools/delegate.ts";
import { TurnNotDispatchedError } from "../turns/intent.ts";
import { TurnDeadline } from "./turn-deadline.ts";
import { consumeStreamWithApprovals } from "./turn-stream.ts";

export { type ChatRequestContextValues, condenseToolResultForModel, type StructuredOutputUsage };

export interface MastraEngineDeps {
  config: CoreConfig;
  modelRouter: ModelRouter;
  localModels: LocalMlxModelManager;
  /** Vision channel manager (MLX Swift VLM server :8082) for image attachments. */
  vlmModels: LocalMlxVlmManager;
  store: MatrixPostgresStore;
  memoryEngine: MatrixMemoryEngine;
  mcpHub: MatrixMCPHub;
  approvalGate: ApprovalGate;
  questionGate: QuestionGate;
  bus: SSEEventBus;
  ragEngine?: MatrixRagEngine;
  networkEngine?: MatrixAgentNetworkEngine;
  evalsEngine?: MatrixEvalsEngine;
  guardrailsEngine?: MatrixGuardrailsEngine;
  voiceEngine?: MatrixVoiceEngine;
  /** Chat-mode-only Mastra Workspace / Sandbox / Skills (`@mastra/core/workspace`). */
  chatWorkspaceEngine?: MatrixChatWorkspaceEngine;
  /** Registered background-task executor tool names for system prompt guidance. */
  backgroundTaskTools?: readonly string[];
  /** Shared unified Mastra instance owned by `createMatrixRuntime()`. */
  mastra: Mastra;
}

/**
 * Thin Mastra runtime adapter for Matrix Agent.
 *
 * Model/tool/context assembly lives in Mastra extension points:
 * - Agent definitions: `mastra/agents/*` (dynamic model, tools, skills, processors,
 *   defaultOptions, workspace, memory)
 * - Per-turn RequestContext preparation: `mastra/context/*`
 * - Tool assembly: `mastra/tools/*`
 * - Stream-to-SSE translation & product persistence: `mastra/adapters/*`
 *
 * This class only coordinates Matrix product messages, workspace lifecycle,
 * approval-stream handling, and business result persistence.
 */
export class MastraChatEngine {
  private readonly deps: MastraEngineDeps;
  private readonly codingAgent: Agent;
  private readonly chatAgent: MatrixChatAgent;
  private readonly mastra: Mastra;
  private readonly toolEmitter: MatrixToolPartEmitter;

  constructor(deps: MastraEngineDeps) {
    this.deps = deps;
    this.toolEmitter = new MatrixToolPartEmitter(deps.bus);

    this.chatAgent = createMatrixChatAgent({
      config: deps.config,
      modelRouter: deps.modelRouter,
      memoryEngine: deps.memoryEngine,
      evalsEngine: deps.evalsEngine,
      guardrailsEngine: deps.guardrailsEngine,
      voiceEngine: deps.voiceEngine,
      chatWorkspaceEngine: deps.chatWorkspaceEngine,
      backgroundTaskTools: deps.backgroundTaskTools,
      mastra: deps.mastra,
      ragEngine: deps.ragEngine,
      networkEngine: deps.networkEngine,
      toolEmitter: this.toolEmitter,
    });

    this.mastra = deps.mastra;
    this.mastra.addAgent(this.chatAgent, "matrixChat");

    this.codingAgent = createMatrixCodingAgent({
      config: deps.config,
      modelRouter: deps.modelRouter,
      memoryEngine: deps.memoryEngine,
      guardrailsEngine: deps.guardrailsEngine,
    });
    // Public registration API instead of the internal `__registerMastra()` hook.
    this.mastra.addAgent(this.codingAgent, "matrixCoding");
  }

  private turnToolDeps(): TurnToolBuildDeps {
    return {
      config: this.deps.config,
      approvalGate: this.deps.approvalGate,
      bus: this.deps.bus,
      mcpHub: this.deps.mcpHub,
      memoryEngine: this.deps.memoryEngine,
      mastra: this.deps.mastra,
      ragEngine: this.deps.ragEngine,
      networkEngine: this.deps.networkEngine,
      toolEmitter: this.toolEmitter,
      chatWorkspaceEngine: this.deps.chatWorkspaceEngine,
    };
  }

  async handleMessage(
    session: Session,
    input: SendMessageRequest,
    assistantMessageId: string,
    signal?: AbortSignal,
    executor?: CodingExecutor,
  ): Promise<void> {
    const codeWorkspace =
      session.mode === "code"
        ? createCodeWorkspace({
            config: this.deps.config,
            basePath: projectRoot(this.deps.config, session),
          })
        : undefined;
    try {
      await codeWorkspace?.ensureInitialized();
      await this.streamMessage(session, input, assistantMessageId, signal, executor, codeWorkspace);
    } finally {
      await codeWorkspace?.destroy();
    }
  }

  private async streamMessage(
    session: Session,
    input: SendMessageRequest,
    assistantMessageId: string,
    signal?: AbortSignal,
    executor?: CodingExecutor,
    codeWorkspace?: MatrixChatWorkspaceEngine,
  ): Promise<void> {
    const task = parseExplicitOpenCodeTask(session.mode, input.content);
    const executorConfigured = Boolean(executor) && this.deps.config.OPENCODE_ENABLED !== false;
    const eligible = canDelegateToOpenCode({
      policy: this.deps.config.OPENCODE_DELEGATION,
      hasExecutor: executorConfigured,
      hasCodeWorkspace: Boolean(codeWorkspace),
      explicitTask: task,
    });
    signal?.throwIfAborted();
    const executorAvailable =
      executorConfigured && codeWorkspace ? await executor!.available().catch(() => false) : false;
    const canDelegate = eligible && executorAvailable;
    signal?.throwIfAborted();
    const { tier, resolved, pupAutoImage } = await resolveTurnModel(
      this.deps.modelRouter,
      session,
      input,
    );
    this.deps.bus.emit(session.id, "message.started", {
      mode: session.mode,
      messageId: assistantMessageId,
      engine: "mastra",
      modelId: resolved.modelId,
    });

    if (task && !canDelegate) {
      throw new TurnNotDispatchedError(
        eligible
          ? "OpenCode 服务不可用，未执行委派。请启动服务或移除 @opencode 后重试。"
          : "OpenCode 委派未启用，未执行任务。请检查 OPENCODE_ENABLED 和 OPENCODE_DELEGATION。",
      );
    }

    const deadline = new TurnDeadline(this.deps.config.MLX_TIMEOUT_MS, signal);
    let delegatedTo: string | undefined;

    try {
      const prepared = await prepareMastraTurn({
        config: this.deps.config,
        modelRouter: this.deps.modelRouter,
        chatAgent: this.chatAgent,
        toolDeps: this.turnToolDeps(),
        session,
        input,
        assistantMessageId,
        tier,
        resolved,
        pupAutoImage,
        task,
        canDelegate,
        executor,
        executorAvailable,
        codeWorkspace,
        signal,
        deadline,
        onDelegated: (executorId) => {
          delegatedTo = executorId;
        },
      });
      const managedAgent = codeWorkspace ? this.codingAgent : this.mastra.getAgent("matrixChat");
      const streamAdapter = new MastraTurnStreamAdapter({
        sessionId: session.id,
        assistantMessageId,
        pupAutoImage: prepared.pupAutoImage,
        bus: this.deps.bus,
        toolEmitter: this.toolEmitter,
        firstTokenTimeoutMs: resolved.isLocal
          ? codeWorkspace
            ? this.deps.config.MLX_CODE_FIRST_TOKEN_TIMEOUT_MS
            : this.deps.config.MLX_CHAT_FIRST_TOKEN_TIMEOUT_MS
          : undefined,
        mcpHub: this.deps.mcpHub,
        memoryEngine: this.deps.memoryEngine,
        guardrailsEngine: this.deps.guardrailsEngine,
        deadline,
        signal,
      });

      const baseStreamOptions = {
        hooks: questionHooks,
        // An explicit @opencode task has one approved execution path. Subsequent
        // steps only summarize the result, including a denial or worker error.
        prepareStep:
          task && canDelegate
            ? ({ stepNumber }: { stepNumber: number }) =>
                stepNumber === 0
                  ? {
                      activeTools: [DELEGATE_OPENCODE_TOOL_ID, "mastra_workspace_read_file"],
                      toolChoice: { type: "tool" as const, toolName: DELEGATE_OPENCODE_TOOL_ID },
                    }
                  : { activeTools: [], toolChoice: "none" as const }
            : undefined,
        requestContext: prepared.requestContext,
        abortSignal: deadline.signal,
        onError({ error }: { error: unknown }) {
          if (!signal?.aborted) {
            streamAdapter.streamError = error;
          }
        },
      };

      const initialResult = await managedAgent.stream(prepared.currentTurnInput, baseStreamOptions);
      const result = await consumeStreamWithApprovals({
        agent: managedAgent,
        initialResult,
        questionGate: this.deps.questionGate,
        baseStreamOptions,
        streamAdapter,
        approvalGate: this.deps.approvalGate,
        mcpHub: this.deps.mcpHub,
        sessionId: session.id,
        signal,
        smoothing:
          this.deps.config.MASTRA_STREAM_SMOOTHING && !prepared.pupAutoImage
            ? {
                delayInMs: this.deps.config.MASTRA_STREAM_SMOOTH_DELAY_MS,
                chunking: this.deps.config.MASTRA_STREAM_SMOOTH_CHUNKING,
              }
            : undefined,
      });

      streamAdapter.finalizeParts();

      if (streamAdapter.streamError && !signal?.aborted) {
        throw streamAdapter.streamError instanceof Error
          ? streamAdapter.streamError
          : new Error(String(streamAdapter.streamError));
      }

      const autoImageCaption = prepared.pupAutoImage ? streamAdapter.autoImageCaption : "";
      if (!signal?.aborted && autoImageCaption.length > 0) {
        await generatePupAutoImage({
          sessionId: session.id,
          prompt: autoImageCaption,
          deadline,
          toolEmitter: this.toolEmitter,
          mcpHub: this.deps.mcpHub,
        });
      }

      const rawUsage = signal?.aborted
        ? undefined
        : await (result.totalUsage ?? result.usage).catch(() => undefined);
      const validUsage = normalizeUsage(rawUsage);

      let tripwireInfo = streamAdapter.tripwireInfo;
      if (!tripwireInfo && result.tripwire) {
        tripwireInfo = {
          reason: result.tripwire.reason,
          processorId: result.tripwire.processorId ?? "guardrail-processor",
          ...(result.tripwire.retry !== undefined ? { retry: result.tripwire.retry } : {}),
          ...(result.tripwire.metadata !== undefined ? { metadata: result.tripwire.metadata } : {}),
        };
      }

      await persistAndCompleteAssistantMessage({
        store: this.deps.store,
        bus: this.deps.bus,
        session,
        input,
        assistantMessageId,
        resolved: prepared.resolved,
        pupAutoImage: prepared.pupAutoImage,
        fullText: streamAdapter.fullText,
        fullReasoning: streamAdapter.fullReasoning,
        delegatedTo,
        usage: validUsage,
        stepCount: streamAdapter.stepCount,
        finishReason: streamAdapter.finishReason,
        tripwireInfo,
        collectedSources: streamAdapter.collectedSources,
        collectedFiles: streamAdapter.collectedFiles,
        signal,
      });
    } finally {
      this.toolEmitter.clearSession(session.id);
      deadline.dispose();
    }
  }
}
