import { expandCapabilities } from "../workspace/capabilities.ts";
import { Mastra } from "@mastra/core";
import type {
  Agent,
  PublicStructuredOutputOptions,
  ToolsetsInput,
} from "@mastra/core/agent";
import type { BrowserContext } from "@mastra/core/browser";
import type { ChunkType } from "@mastra/core/stream";
import type { UserContent } from "ai";
import type {
  ModelTier,
  SendMessageRequest,
  Session,
} from "@matrix-agent/shared-types";
import type {
  CoreConfig,
  MatrixPostgresStore,
  ModelRouter,
  ResolvedModel,
} from "@matrix-agent/core-infra";
import type { ApprovalGate } from "../approval/gate.ts";
import type { MatrixBackgroundTasksEngine } from "../background-tasks/mastra-background-tasks.ts";
import type { SSEEventBus } from "../bus/sse-bus.ts";
import type { MatrixEvalsEngine } from "../evals/mastra-evals.ts";
import type {
  GuardrailTripwireInfo,
  MatrixGuardrailsEngine,
} from "../guardrails/mastra-guardrails.ts";
import type { MatrixMastraHarnessEngine } from "../harness/mastra-harness.ts";
import type { MatrixMCPHub } from "../mcp/mastra-mcp.ts";
import type { MatrixMemoryEngine } from "../memory/mastra-memory.ts";
import type { LocalMlxModelManager, LocalMlxVlmManager } from "../mlx/model-manager.ts";
import type { MatrixAgentNetworkEngine } from "../network/mastra-network.ts";
import type { MatrixRagEngine } from "../rag/mastra-rag.ts";
import {
  buildVNextStreamPipeline,
  VNextStreamReplayRegistry,
  type VNextSmoothConfig,
  type VNextStreamFormat,
} from "../streaming/vnext-stream.ts";
import { resolveTurnModel } from "../turns/gateway.ts";
import type { MatrixVoiceEngine } from "../voice/mastra-voice.ts";
import type { MatrixWorkflowEngine } from "../workflows/mastra-workflows.ts";
import { projectRoot } from "../workspace/coding-policy.ts";
import { codingTools } from "../workspace/coding-tools.ts";
import { createCodeWorkspace, type MatrixChatWorkspaceEngine } from "../workspace/mastra-workspace.ts";
import {
  buildApprovalScope,
  buildUserContentWithAttachments,
  persistAndCompleteAssistantMessage,
} from "../mastra/adapters/message-adapter.ts";
import {
  MastraTurnStreamAdapter,
  MatrixToolPartEmitter,
  wrapTurnStream,
} from "../mastra/adapters/stream-adapter.ts";
import { createMatrixChatAgent, type MatrixChatAgent } from "../mastra/agents/chat-agent.ts";
import { createMatrixCodingAgent } from "../mastra/agents/code-agent.ts";
import {
  buildStructuredOutputOptions,
  buildTurnInstructions,
  createTurnRequestContext,
  DEFAULT_CHAT_INSTRUCTIONS,
  normalizeUsage,
  type ChatRequestContextValues,
  type InferStructuredOutput,
  type StructuredOutputCallOptions,
  type StructuredOutputSchema,
  type StructuredOutputUsage,
} from "../mastra/context/turn-context.ts";
import {
  buildMastraChatTools,
  condenseToolResultForModel,
  getMCPCoreTools,
} from "../mastra/tools/chat-tools.ts";
import { TurnNotDispatchedError } from "../turns/intent.ts";
import type { CodingExecutor } from "./coding-executor.ts";
import {
  canDelegateToOpenCode,
  createOpenCodeTools,
  parseExplicitOpenCodeTask,
} from "./delegate-opencode-tool.ts";
import { TurnDeadline } from "./turn-deadline.ts";

export {
  condenseToolResultForModel,
  type ChatRequestContextValues,
  type InferStructuredOutput,
  type StructuredOutputCallOptions,
  type StructuredOutputSchema,
  type StructuredOutputUsage,
};

export interface MastraEngineDeps {
  config: CoreConfig;
  modelRouter: ModelRouter;
  localModels: LocalMlxModelManager;
  /** Vision channel manager (mlx_vlm.server :8083) for image attachments. */
  vlmModels: LocalMlxVlmManager;
  store: MatrixPostgresStore;
  memoryEngine: MatrixMemoryEngine;
  mcpHub: MatrixMCPHub;
  approvalGate: ApprovalGate;
  bus: SSEEventBus;
  workflowEngine?: MatrixWorkflowEngine;
  ragEngine?: MatrixRagEngine;
  networkEngine?: MatrixAgentNetworkEngine;
  evalsEngine?: MatrixEvalsEngine;
  guardrailsEngine?: MatrixGuardrailsEngine;
  streamReplayRegistry?: VNextStreamReplayRegistry;
  voiceEngine?: MatrixVoiceEngine;
  /** Chat-mode-only Mastra Workspace / Sandbox / Skills (`@mastra/core/workspace`). */
  chatWorkspaceEngine?: MatrixChatWorkspaceEngine;
  /** Chat-mode Mastra Harness (`@mastra/core/harness`) + `MastraBrowser` (`@mastra/core/browser`). */
  harnessEngine?: MatrixMastraHarnessEngine;
  /** Mastra Background Tasks engine (`@mastra/core/background-tasks`). */
  backgroundTasksEngine?: MatrixBackgroundTasksEngine;
  /** Optional shared unified Mastra instance (used by @mastra/hono + Mastra Studio). */
  mastra?: Mastra;
}

export interface VNextStreamCallOptions {
  prompt: string | Array<{ role: "user"; content: UserContent }>;
  instructions?: string;
  modelTier?: ModelTier;
  localModelId?: string;
  session?: Session;
  enableTools?: boolean;
  maxSteps?: number;
  /** Output wire format: native Mastra VNext, AI SDK v5, or UI Message stream. */
  format?: VNextStreamFormat;
  /** Enable `@mastra/core/stream` `smoothStream()` chunk pacing. */
  smooth?: boolean | VNextSmoothConfig;
  /** Cache stream chunks via `withStreamCaching` so they can be replayed by `runId`. */
  cacheForReplay?: boolean;
  /** Optional structured output schema (Zod or JSON Schema). */
  output?: StructuredOutputSchema;
  structuredInstructions?: string;
  jsonPromptInjection?: boolean | "system" | "inline" | "auto";
  errorStrategy?: "strict" | "warn" | "fallback";
  fallbackValue?: unknown;
  disableGuardrails?: boolean;
  browser?: BrowserContext;
  signal?: AbortSignal;
}

export interface VNextStreamResult {
  runId: string;
  format: VNextStreamFormat;
  cached: boolean;
  stream: AsyncIterable<unknown>;
  text: Promise<string>;
  usage: Promise<StructuredOutputUsage | undefined>;
  finishReason: Promise<string | undefined>;
  tripwire: () => GuardrailTripwireInfo | undefined;
  modelId: string;
  provider: string;
}

export interface StructuredGenerateResult<TOutput> {
  object: TOutput;
  text: string;
  modelId: string;
  provider: string;
  usage?: StructuredOutputUsage;
}

export interface StructuredStreamResult<TOutput> {
  objectStream: AsyncIterable<Partial<TOutput>>;
  textStream: AsyncIterable<string>;
  fullStream: AsyncIterable<unknown>;
  object: Promise<TOutput>;
  text: Promise<string>;
  usage: Promise<StructuredOutputUsage | undefined>;
  modelId: string;
  provider: string;
}

/**
 * Thin Mastra runtime adapter for Matrix Agent.
 *
 * Delegates Agent construction (`mastra/agents/*`), per-turn `RequestContext`
 * (`mastra/context/turn-context.ts`), built-in tools (`mastra/tools/chat-tools.ts`),
 * stream-to-SSE translation (`mastra/adapters/stream-adapter.ts`), and product
 * message persistence (`mastra/adapters/message-adapter.ts`) to focused modules,
 * while retaining model-guard scheduling, local MLX weight swaps, and turn orchestration.
 */
export class MastraChatEngine {
  private readonly deps: MastraEngineDeps;
  private readonly codingAgent: Agent;
  private readonly chatAgent: MatrixChatAgent;
  private readonly mastra: Mastra;
  private readonly streamReplayRegistry: VNextStreamReplayRegistry;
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
      harnessEngine: deps.harnessEngine,
      backgroundTasksEngine: deps.backgroundTasksEngine,
      buildTurnTools: (ctx) =>
        buildMastraChatTools(
          {
            memoryEngine: this.deps.memoryEngine,
            workflowEngine: this.deps.workflowEngine,
            ragEngine: this.deps.ragEngine,
            networkEngine: this.deps.networkEngine,
            toolEmitter: this.toolEmitter,
          },
          {
            sessionId: ctx.sessionId,
            modelTier: ctx.modelTier,
            deadline: ctx.deadline,
          },
        ),
    });

    if (deps.mastra) {
      this.mastra = deps.mastra;
      this.mastra.addAgent(this.chatAgent, "matrixChat");
    } else {
      this.mastra = new Mastra({
        agents: { matrixChat: this.chatAgent },
        mcpServers: this.deps.mcpHub.getMastraMCPServers(),
      });
    }

    this.codingAgent = createMatrixCodingAgent({
      modelRouter: deps.modelRouter,
      memoryEngine: deps.memoryEngine,
      guardrailsEngine: deps.guardrailsEngine,
    });
    this.codingAgent.__registerMastra(this.mastra);

    if (this.deps.harnessEngine) {
      this.deps.harnessEngine.bindChatAgent(this.chatAgent, this.mastra, this.codingAgent);
    }

    this.streamReplayRegistry =
      deps.streamReplayRegistry ?? new VNextStreamReplayRegistry(this.mastra);
  }

  /** Returns the VNext stream replay registry backed by `Mastra.getServerCache()`. */
  getStreamReplayRegistry(): VNextStreamReplayRegistry {
    return this.streamReplayRegistry;
  }

  /** Returns the singleton `Mastra` runtime instance reused across all turns. */
  getMastra(): Mastra {
    return this.mastra;
  }

  /** Returns the singleton chat `Agent` registered on the `Mastra` instance. */
  getChatAgent() {
    return this.mastra.getAgent("matrixChat");
  }

  /** Cloud turns keep the larger floor; local MLX uses the configured cap. */
  private maxOutputTokensFor(resolved: ResolvedModel): number {
    return resolved.isLocal
      ? this.deps.config.MLX_MAX_TOKENS
      : Math.max(8192, this.deps.config.MLX_MAX_TOKENS);
  }

  /**
   * Runs `fn` under the MLX serial-model guard, loading/swapping local weights
   * first. The idle deadline is suspended while waiting in the queue and while
   * loading, then resumed once generation starts.
   */
  private async runWithModelGuard<T>(
    resolved: ResolvedModel,
    label: string,
    deadline: TurnDeadline,
    signal: AbortSignal | undefined,
    fn: () => Promise<T>,
  ): Promise<T> {
    deadline.suspend();
    let deadlineResumed = false;
    const resumeDeadlineOnce = () => {
      if (!deadlineResumed) {
        deadlineResumed = true;
        deadline.resume();
      }
    };

    try {
      return await this.deps.modelRouter.executeWithGuard(
        resolved,
        label,
        async () => {
          if (resolved.isLocal) {
            if (resolved.provider === "mlx-vlm") {
              await this.deps.vlmModels.ensureLoaded(resolved.modelId);
            } else {
              await this.deps.localModels.ensureLoaded(resolved.modelId);
            }
          }
          resumeDeadlineOnce();
          return fn();
        },
        { priority: "normal", signal },
      );
    } finally {
      resumeDeadlineOnce();
    }
  }

  /**
   * Holds the MLX model guard across the entire lifetime of a returned stream
   * handle (shared by `streamStructured` and `streamVNext`).
   */
  private runGuardedStream<THandle>(params: {
    sessionId: string;
    label: string;
    resolved: ResolvedModel;
    deadline: TurnDeadline;
    signal?: AbortSignal;
    start: () => Promise<{ handle: THandle; waitUntilDone: Promise<unknown> }>;
  }): Promise<THandle> {
    const { sessionId, label, resolved, deadline, signal, start } = params;
    let resolveReady!: (handle: THandle) => void;
    let rejectReady!: (err: unknown) => void;
    const readyPromise = new Promise<THandle>((res, rej) => {
      resolveReady = res;
      rejectReady = rej;
    });

    void (async () => {
      let settledReady = false;
      try {
        await this.runWithModelGuard(resolved, label, deadline, signal, async () => {
          const { handle, waitUntilDone } = await start();
          settledReady = true;
          resolveReady(handle);

          await Promise.race([
            waitUntilDone,
            new Promise<void>((resolveAbort) => {
              if (deadline.signal.aborted) {
                resolveAbort();
                return;
              }
              deadline.signal.addEventListener("abort", () => resolveAbort(), { once: true });
            }),
          ]);
        });
      } catch (err) {
        if (!settledReady) {
          settledReady = true;
          rejectReady(err);
        }
      } finally {
        this.toolEmitter.clearSession(sessionId);
        deadline.dispose();
      }
    })();

    return readyPromise;
  }

  /**
   * Executes a non-streaming `Agent.generate()` call on the singleton `Mastra`
   * agent with Zod (or JSON Schema) structured output validation (`structuredOutput`).
   */
  async generateStructured<TSchema extends StructuredOutputSchema>(
    options: StructuredOutputCallOptions<TSchema>,
  ): Promise<StructuredGenerateResult<InferStructuredOutput<TSchema>>> {
    type TOutput = InferStructuredOutput<TSchema>;

    const tier = options.modelTier ?? options.session?.modelTier ?? "local";
    const resolved = this.deps.modelRouter.resolve(tier, "chat", options.localModelId);
    const sessionId = options.session?.id ?? `structured-${crypto.randomUUID()}`;
    const enableTools = Boolean(options.enableTools);
    const instructions = options.instructions ?? DEFAULT_CHAT_INSTRUCTIONS;

    const deadline = new TurnDeadline(this.deps.config.MLX_TIMEOUT_MS, options.signal);
    const requestContext = createTurnRequestContext(
      {
        sessionId,
        modelTier: tier,
        resolved,
        instructions,
        pupAutoImage: false,
        enableTools,
        disableMemoryProcessors: !options.session,
        signal: options.signal,
        deadline,
      },
      this.deps.harnessEngine,
    );

    const mcpTools = enableTools ? getMCPCoreTools(this.deps.mcpHub) : {};
    const toolsets: ToolsetsInput = Object.keys(mcpTools).length > 0 ? { mcp: mcpTools } : {};
    const managedAgent = this.mastra.getAgent("matrixChat");
    const structuredOutput = buildStructuredOutputOptions(options);

    try {
      return await this.runWithModelGuard(
        resolved,
        `mastra:structured:generate:${sessionId}`,
        deadline,
        options.signal,
        async () => {
          const result = await managedAgent.generate(options.prompt, {
            requestContext,
            structuredOutput: structuredOutput as PublicStructuredOutputOptions<any>,
            toolsets,
            maxSteps: options.maxSteps ?? (enableTools ? 6 : 1),
            ...(options.session
              ? { memory: this.deps.memoryEngine.getMemoryCallOptions(options.session) }
              : {}),
            modelSettings: {
              maxOutputTokens: this.maxOutputTokensFor(resolved),
              maxRetries: resolved.isLocal ? 0 : 2,
            },
            abortSignal: deadline.signal,
          });

          return {
            object: result.object as TOutput,
            text: result.text,
            modelId: resolved.modelId,
            provider: resolved.provider,
            usage: normalizeUsage(result.usage),
          };
        },
      );
    } finally {
      this.toolEmitter.clearSession(sessionId);
      deadline.dispose();
    }
  }

  /**
   * Executes a streaming `Agent.stream()` call on the singleton `Mastra` agent
   * with Zod (or JSON Schema) structured output (`structuredOutput`).
   */
  async streamStructured<TSchema extends StructuredOutputSchema>(
    options: StructuredOutputCallOptions<TSchema>,
  ): Promise<StructuredStreamResult<InferStructuredOutput<TSchema>>> {
    type TOutput = InferStructuredOutput<TSchema>;

    const tier = options.modelTier ?? options.session?.modelTier ?? "local";
    const resolved = this.deps.modelRouter.resolve(tier, "chat", options.localModelId);
    const sessionId = options.session?.id ?? `structured-${crypto.randomUUID()}`;
    const enableTools = Boolean(options.enableTools);
    const instructions = options.instructions ?? DEFAULT_CHAT_INSTRUCTIONS;

    const deadline = new TurnDeadline(this.deps.config.MLX_TIMEOUT_MS, options.signal);
    const requestContext = createTurnRequestContext(
      {
        sessionId,
        modelTier: tier,
        resolved,
        instructions,
        pupAutoImage: false,
        enableTools,
        disableMemoryProcessors: !options.session,
        signal: options.signal,
        deadline,
      },
      this.deps.harnessEngine,
    );

    const mcpTools = enableTools ? getMCPCoreTools(this.deps.mcpHub) : {};
    const toolsets: ToolsetsInput = Object.keys(mcpTools).length > 0 ? { mcp: mcpTools } : {};
    const managedAgent = this.mastra.getAgent("matrixChat");
    const structuredOutput = buildStructuredOutputOptions(options);

    return this.runGuardedStream<StructuredStreamResult<TOutput>>({
      sessionId,
      label: `mastra:structured:stream:${sessionId}`,
      resolved,
      deadline,
      signal: options.signal,
      start: async () => {
        const streamResult = await managedAgent.stream(options.prompt, {
          requestContext,
          structuredOutput: structuredOutput as PublicStructuredOutputOptions<any>,
          toolsets,
          maxSteps: options.maxSteps ?? (enableTools ? 6 : 1),
          ...(options.session
            ? { memory: this.deps.memoryEngine.getMemoryCallOptions(options.session) }
            : {}),
          modelSettings: {
            maxOutputTokens: this.maxOutputTokensFor(resolved),
            maxRetries: resolved.isLocal ? 0 : 2,
          },
          abortSignal: deadline.signal,
        });

        const objectPromise = Promise.resolve(streamResult.object) as Promise<TOutput>;
        const textPromise = Promise.resolve(streamResult.text);
        const usagePromise = Promise.resolve(streamResult.usage)
          .then((raw) => normalizeUsage(raw))
          .catch(() => undefined);

        return {
          handle: {
            objectStream: wrapTurnStream(
              streamResult.objectStream as AsyncIterable<Partial<TOutput>>,
              deadline,
              options.signal,
            ),
            textStream: wrapTurnStream(streamResult.textStream, deadline, options.signal),
            fullStream: wrapTurnStream(streamResult.fullStream, deadline, options.signal),
            object: objectPromise,
            text: textPromise,
            usage: usagePromise,
            modelId: resolved.modelId,
            provider: resolved.provider,
          },
          waitUntilDone: Promise.allSettled([objectPromise, textPromise]),
        };
      },
    });
  }

  /**
   * Executes a Mastra VNext `Agent.stream()` call with native VNext, AI SDK v5,
   * or UI Message output formatting, optional smoothing, replay caching, and
   * Guardrails tripwire metadata exposure.
   */
  async streamVNext(options: VNextStreamCallOptions): Promise<VNextStreamResult> {
    const tier = options.modelTier ?? options.session?.modelTier ?? "local";
    const resolved = this.deps.modelRouter.resolve(tier, "chat", options.localModelId);
    const sessionId = options.session?.id ?? `vnext-${crypto.randomUUID()}`;
    const enableTools = Boolean(options.enableTools);
    const instructions = options.instructions ?? DEFAULT_CHAT_INSTRUCTIONS;

    const deadline = new TurnDeadline(this.deps.config.MLX_TIMEOUT_MS, options.signal);
    const requestContext = createTurnRequestContext(
      {
        sessionId,
        modelTier: tier,
        resolved,
        instructions,
        pupAutoImage: false,
        enableTools,
        disableMemoryProcessors: !options.session,
        disableGuardrails: options.disableGuardrails,
        browser: options.browser,
        signal: options.signal,
        deadline,
      },
      this.deps.harnessEngine,
    );

    const mcpTools = enableTools ? getMCPCoreTools(this.deps.mcpHub) : {};
    const toolsets: ToolsetsInput = Object.keys(mcpTools).length > 0 ? { mcp: mcpTools } : {};
    const managedAgent = this.mastra.getAgent("matrixChat");
    const structuredOutput = options.output
      ? buildStructuredOutputOptions({
          prompt: options.prompt,
          output: options.output,
          structuredInstructions: options.structuredInstructions,
          jsonPromptInjection: options.jsonPromptInjection,
          errorStrategy: options.errorStrategy,
          fallbackValue: options.fallbackValue as Record<string, unknown> | undefined,
        })
      : undefined;

    return this.runGuardedStream<VNextStreamResult>({
      sessionId,
      label: `mastra:vnext:stream:${sessionId}`,
      resolved,
      deadline,
      signal: options.signal,
      start: async () => {
        const baseStreamOpts = {
          requestContext,
          toolsets,
          maxSteps: options.maxSteps ?? (enableTools ? 6 : 1),
          ...(options.session
            ? { memory: this.deps.memoryEngine.getMemoryCallOptions(options.session) }
            : {}),
          modelSettings: {
            maxOutputTokens: this.maxOutputTokensFor(resolved),
            maxRetries: resolved.isLocal ? 0 : 2,
          },
          abortSignal: deadline.signal,
        };

        const streamResult = structuredOutput
          ? await managedAgent.stream(options.prompt, {
              ...baseStreamOpts,
              structuredOutput: structuredOutput as PublicStructuredOutputOptions<any>,
            })
          : await managedAgent.stream(options.prompt, baseStreamOpts);

        const pipeline = buildVNextStreamPipeline(
          streamResult.fullStream as unknown as ReadableStream<ChunkType<any>>,
          {
            format: options.format ?? "mastra",
            smooth:
              options.smooth !== undefined
                ? options.smooth
                : this.deps.config.MASTRA_STREAM_SMOOTHING
                  ? {
                      delayInMs: this.deps.config.MASTRA_STREAM_SMOOTH_DELAY_MS,
                      chunking: this.deps.config.MASTRA_STREAM_SMOOTH_CHUNKING,
                    }
                  : false,
            cacheForReplay: Boolean(options.cacheForReplay),
            modelId: resolved.modelId,
            provider: resolved.provider,
            replayRegistry: this.streamReplayRegistry,
          },
        );

        const textPromise = Promise.resolve(streamResult.text).catch(() => "");
        const usagePromise = Promise.resolve(streamResult.totalUsage ?? streamResult.usage)
          .then((raw) => normalizeUsage(raw))
          .catch(() => undefined);
        const finishReasonPromise = Promise.resolve(streamResult.finishReason).catch(
          () => undefined,
        );

        return {
          handle: {
            runId: pipeline.runId,
            format: pipeline.format,
            cached: pipeline.cached,
            stream: wrapTurnStream(pipeline.stream, deadline, options.signal),
            text: textPromise,
            usage: usagePromise,
            finishReason: finishReasonPromise,
            tripwire: () => {
              const tw = streamResult.tripwire;
              if (!tw) return undefined;
              return {
                reason: tw.reason,
                processorId: tw.processorId ?? "guardrail-processor",
                retry: tw.retry,
                metadata: tw.metadata,
              };
            },
            modelId: resolved.modelId,
            provider: resolved.provider,
          },
          waitUntilDone: Promise.allSettled([textPromise, finishReasonPromise]),
        };
      },
    });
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
    const workspace = codeWorkspace ?? this.deps.chatWorkspaceEngine;
    const eligible = canDelegateToOpenCode({
      policy: this.deps.config.OPENCODE_DELEGATION,
      hasExecutor: Boolean(executor) && this.deps.config.OPENCODE_ENABLED !== false,
      hasCodeWorkspace: Boolean(codeWorkspace),
      explicitTask: task,
    });
    signal?.throwIfAborted();
    const canDelegate = eligible && !!executor && await executor.available().catch(() => false);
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
      throw new TurnNotDispatchedError(eligible
        ? "OpenCode 服务不可用，未执行委派。请启动服务或移除 @opencode 后重试。"
        : "OpenCode 委派未启用，未执行任务。请检查 OPENCODE_ENABLED 和 OPENCODE_DELEGATION。");
    }
    const explicitSkillPrompt =
      !pupAutoImage && workspace
        ? await workspace.resolveSkillDirectivePrompt(input.content).catch(() => null)
        : null;

    const instructions = buildTurnInstructions({
      session,
      input,
      pupAutoImage,
      hasCodeWorkspace: Boolean(codeWorkspace),
      canDelegate,
      explicitTask: task,
      explicitSkillPrompt,
    });

    let managedAgent = codeWorkspace ? this.codingAgent : this.mastra.getAgent("matrixChat");
    if (!pupAutoImage && this.deps.harnessEngine) {
      const effectiveThreadId = session.mastraThreadId || session.id;
      const live = await this.deps.harnessEngine.getOrCreateChatSession({
        sessionId: session.id,
        threadId: effectiveThreadId,
        resourceId: this.deps.memoryEngine.getResourceId(),
        modeId: session.mode,
      });
      managedAgent = live.mode.resolve().agent ?? managedAgent;
    }

    const deadline = new TurnDeadline(this.deps.config.MLX_TIMEOUT_MS, signal);
    const mcpTools =
      pupAutoImage || codeWorkspace
        ? {}
        : Object.fromEntries(
            Object.entries(getMCPCoreTools(this.deps.mcpHub)).filter(
              ([name]) => name !== "image_generate" && name !== "image_edit",
            ),
          );

    const requestContext = createTurnRequestContext(
      {
        sessionId: session.id,
        modelTier: tier,
        resolved,
        instructions,
        pupAutoImage,
        enableTools: !pupAutoImage,
        disableMemoryProcessors: pupAutoImage,
        codeWorkspace,
        signal,
        deadline,
      },
      this.deps.harnessEngine,
    );

    let delegatedTo: string | undefined;

    try {
      await this.runWithModelGuard(
        resolved,
        `mastra:${session.mode}:${session.id}`,
        deadline,
        signal,
        async () => {
          const combinedSignal = deadline.signal;
          const content = codeWorkspace && !task
            ? await expandCapabilities(codeWorkspace.getBasePath(), input.content)
            : input.content;
          const attachmentContent = buildUserContentWithAttachments({ ...input, content }, resolved.provider);
          const currentTurnInput:
            | string
            | Array<{ role: "user"; content: UserContent }> = attachmentContent
            ? [{ role: "user", content: attachmentContent }]
            : content;

          const toolsets: ToolsetsInput =
            Object.keys(mcpTools).length > 0 ? { mcp: mcpTools } : {};

          if (codeWorkspace && !(task && canDelegate)) {
            toolsets.project = codingTools(
              codeWorkspace.getWorkspace(),
              codeWorkspace.getBasePath(),
              session.id,
              this.deps.approvalGate,
              combinedSignal,
              (diff) =>
                this.deps.bus.emit(session.id, "code.diff", {
                  ...diff,
                  messageId: assistantMessageId,
                }),
            );
          }
          if (canDelegate && executor && codeWorkspace) {
            toolsets.delegation = createOpenCodeTools({
              executor,
              approvalGate: this.deps.approvalGate,
              deadline,
              signal: combinedSignal,
              session,
              workspaceRoot: codeWorkspace.getBasePath(),
              platform: input.platform,
              modelTier: tier,
              localModelId: input.localModelId,
              resolvedModel: resolved,
              assistantMessageId,
              explicitTask: task,
              onDelegated: (executorId) => {
                delegatedTo = executorId;
              },
            });
          }
          if (!pupAutoImage && !codeWorkspace && this.deps.chatWorkspaceEngine) {
            await this.deps.chatWorkspaceEngine.ensureInitialized().catch(() => {});
          }

          const streamAdapter = new MastraTurnStreamAdapter({
            sessionId: session.id,
            assistantMessageId,
            pupAutoImage,
            bus: this.deps.bus,
            toolEmitter: this.toolEmitter,
            mcpHub: this.deps.mcpHub,
            memoryEngine: this.deps.memoryEngine,
            guardrailsEngine: this.deps.guardrailsEngine,
            deadline,
            signal,
          });

          const baseStreamOptions = {
            requestContext,
            toolsets,
            maxSteps: codeWorkspace ? 24 : 6,
            ...(!pupAutoImage
              ? { memory: this.deps.memoryEngine.getMemoryCallOptions(session) }
              : {}),
            modelSettings: {
              maxOutputTokens: this.maxOutputTokensFor(resolved),
              maxRetries: resolved.isLocal ? 0 : 2,
            },
            abortSignal: combinedSignal,
            onError({ error }: { error: unknown }) {
              if (!signal?.aborted) {
                streamAdapter.streamError = error;
              }
            },
          };

          let result = await managedAgent.stream(currentTurnInput, baseStreamOptions);

          const MAX_APPROVAL_RESUMES = 10;
          for (let approvalPass = 0; approvalPass <= MAX_APPROVAL_RESUMES; approvalPass++) {
            const pipeline = buildVNextStreamPipeline(
              result.fullStream as unknown as ReadableStream<ChunkType<any>>,
              {
                format: "mastra",
                smooth:
                  this.deps.config.MASTRA_STREAM_SMOOTHING && !pupAutoImage
                    ? {
                        delayInMs: this.deps.config.MASTRA_STREAM_SMOOTH_DELAY_MS,
                        chunking: this.deps.config.MASTRA_STREAM_SMOOTH_CHUNKING,
                      }
                    : false,
                cacheForReplay: !pupAutoImage && approvalPass === 0,
                replayRegistry: this.streamReplayRegistry,
                runId: assistantMessageId,
                modelId: resolved.modelId,
                provider: resolved.provider,
              },
            );

            const pendingApprovals = await streamAdapter.consumePass(pipeline.stream);
            if (pendingApprovals.length === 0 || signal?.aborted) {
              break;
            }

            for (const pendingApproval of pendingApprovals) {
              if (signal?.aborted) break;
              const toolDef = this.deps.mcpHub.getTool(pendingApproval.toolName);
              const { approved } = await this.deps.approvalGate.requireApproval({
                sessionId: session.id,
                engine: "mastra",
                toolName: pendingApproval.toolName,
                riskLevel: toolDef?.riskLevel ?? "high",
                summary: `Execute tool "${pendingApproval.toolName}" with args: ${JSON.stringify(pendingApproval.args).slice(0, 180)}`,
                payload: {
                  args: pendingApproval.args,
                  runId: pendingApproval.runId,
                  toolCallId: pendingApproval.toolCallId,
                },
                scope: buildApprovalScope(pendingApproval.args),
                signal,
              });

              if (signal?.aborted) break;

              if (approved) {
                result = await managedAgent.approveToolCall({
                  ...baseStreamOptions,
                  runId: pendingApproval.runId,
                  toolCallId: pendingApproval.toolCallId,
                });
              } else {
                const reason = "Rejected by user approval gate";
                streamAdapter.recordApprovalDenied(pendingApproval, reason);
                result = await managedAgent.declineToolCall({
                  ...baseStreamOptions,
                  runId: pendingApproval.runId,
                  toolCallId: pendingApproval.toolCallId,
                  reason,
                });
              }
            }
            if (signal?.aborted) break;
          }

          streamAdapter.finalizeParts();

          if (streamAdapter.streamError && !signal?.aborted) {
            throw streamAdapter.streamError instanceof Error
              ? streamAdapter.streamError
              : new Error(String(streamAdapter.streamError));
          }

          if (!signal?.aborted && pupAutoImage && streamAdapter.fullText.trim().length > 0) {
            await this.generatePupAutoImage(session.id, streamAdapter.fullText.trim(), deadline);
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
              ...(result.tripwire.metadata !== undefined
                ? { metadata: result.tripwire.metadata }
                : {}),
            };
          }

          await persistAndCompleteAssistantMessage({
            store: this.deps.store,
            bus: this.deps.bus,
            session,
            input,
            assistantMessageId,
            resolved,
            pupAutoImage,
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
        },
      );
    } finally {
      this.toolEmitter.clearSession(session.id);
      deadline.dispose();
    }
  }

  /**
   * Runs the PUP auto-image turn's single `image.generate` call outside the
   * agent loop, suspending the idle deadline for the image model's own budget.
   */
  private async generatePupAutoImage(
    sessionId: string,
    prompt: string,
    deadline?: TurnDeadline,
  ): Promise<void> {
    const callId = crypto.randomUUID();
    const toolName = "image.generate";
    const args = { prompt, upsample: false };
    this.toolEmitter.emitToolStarted(sessionId, callId, toolName, args);
    deadline?.suspend();
    try {
      const result = await this.deps.mcpHub.invokeTool(toolName, args);
      this.toolEmitter.emitToolResult(sessionId, callId, toolName, true, result);
    } catch (err) {
      const errorPayload = { error: err instanceof Error ? err.message : String(err) };
      this.toolEmitter.emitToolResult(sessionId, callId, toolName, false, errorPayload);
    } finally {
      this.toolEmitter.deleteToolPart(sessionId, callId);
      deadline?.resume();
    }
  }
}
