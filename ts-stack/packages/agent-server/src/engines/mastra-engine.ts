import type { Mastra } from "@mastra/core";
import type { Agent } from "@mastra/core/agent";
import type { RequestContext } from "@mastra/core/request-context";
import {
  resolveModelProfile as buildModelProfile,
  type CoreConfig,
  type MatrixPostgresStore,
  type ModelCapabilityProfile,
  type ModelRouter,
  type ResolvedModel,
} from "@matrix-agent/core-infra";
import type { SendMessageRequest, Session } from "@matrix-agent/shared-types";
import type { UserContent } from "ai";
import type { ApprovalGate } from "../approval/gate.ts";
import type { SSEEventBus } from "../bus/sse-bus.ts";
import type { MatrixEvalsEngine } from "../evals/mastra-evals.ts";
import type { MatrixGuardrailsEngine } from "../guardrails/mastra-guardrails.ts";
import {
  buildUserContentWithAttachments,
  persistAndCompleteAssistantMessage,
} from "../mastra/adapters/message-adapter.ts";
import {
  MastraTurnStreamAdapter,
  MatrixToolPartEmitter,
} from "../mastra/adapters/stream-adapter.ts";
import { createMatrixChatAgent, type MatrixChatAgent } from "../mastra/agents/chat-agent.ts";
import { createMatrixCodingAgent } from "../mastra/agents/code-agent.ts";
import {
  computeContextBudget,
  resolveMaxOutputTokens,
  toolSchemaTokenBudget,
} from "../mastra/context/context-budget.ts";
import {
  buildTurnInstructions,
  type ChatRequestContextValues,
  createTurnRequestContext,
  DEFAULT_CHAT_INSTRUCTIONS,
  normalizeUsage,
  parseSkillDirectiveName,
  type StructuredOutputUsage,
} from "../mastra/context/turn-context.ts";
import { buildMastraChatTools, condenseToolResultForModel } from "../mastra/tools/chat-tools.ts";
import type { MatrixMCPHub } from "../mcp/mastra-mcp.ts";
import type { MatrixMemoryEngine } from "../memory/mastra-memory.ts";
import type { LocalMlxModelManager, LocalMlxVlmManager } from "../mlx/model-manager.ts";
import type { MatrixAgentNetworkEngine } from "../network/mastra-network.ts";
import type { MatrixRagEngine } from "../rag/mastra-rag.ts";
import { resolveTurnModel } from "../turns/gateway.ts";
import { TurnNotDispatchedError } from "../turns/intent.ts";
import type { MatrixVoiceEngine } from "../voice/mastra-voice.ts";
import { expandCapabilities } from "../workspace/capabilities.ts";
import { projectRoot } from "../workspace/coding-policy.ts";
import {
  createCodeWorkspace,
  type MatrixChatWorkspaceEngine,
} from "../workspace/mastra-workspace.ts";
import type { CodingExecutor } from "./coding-executor.ts";
import { canDelegateToOpenCode, parseExplicitOpenCodeTask } from "./delegate-opencode-tool.ts";
import { TurnDeadline } from "./turn-deadline.ts";
import { consumeStreamWithApprovals } from "./turn-stream.ts";
import { buildTurnToolsets } from "./turn-toolsets.ts";

export { type ChatRequestContextValues, condenseToolResultForModel, type StructuredOutputUsage };

export interface MastraEngineDeps {
  config: CoreConfig;
  modelRouter: ModelRouter;
  localModels: LocalMlxModelManager;
  /** Vision channel manager (MLX Swift VLM server :8083) for image attachments. */
  vlmModels: LocalMlxVlmManager;
  store: MatrixPostgresStore;
  memoryEngine: MatrixMemoryEngine;
  mcpHub: MatrixMCPHub;
  approvalGate: ApprovalGate;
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
      buildTurnTools: (ctx) =>
        buildMastraChatTools(
          {
            memoryEngine: this.deps.memoryEngine,
            mastra: this.deps.mastra,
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

    this.mastra = deps.mastra;
    this.mastra.addAgent(this.chatAgent, "matrixChat");

    this.codingAgent = createMatrixCodingAgent({
      modelRouter: deps.modelRouter,
      memoryEngine: deps.memoryEngine,
      guardrailsEngine: deps.guardrailsEngine,
    });
    // Public registration API instead of the internal `__registerMastra()` hook.
    this.mastra.addAgent(this.codingAgent, "matrixCoding");
  }

  /** Cloud turns keep the larger floor; local MLX uses the configured cap. */
  private maxOutputTokensFor(resolved: ResolvedModel, profile?: ModelCapabilityProfile): number {
    const configured = resolved.isLocal
      ? this.deps.config.MLX_MAX_TOKENS
      : Math.max(8192, this.deps.config.MLX_MAX_TOKENS);
    return profile ? resolveMaxOutputTokens(profile, configured) : configured;
  }

  private resolveCapabilityProfile(resolved: ResolvedModel): ModelCapabilityProfile {
    if (resolved.profile) return resolved.profile;
    // Read the same profile cache warmed by createMatrixRuntime(); never block a
    // turn on an ad-hoc `/models` network fetch just to build the prompt budget.
    if (typeof this.deps.modelRouter.getConfiguredModelProfile === "function") {
      return this.deps.modelRouter.getConfiguredModelProfile(resolved.provider, resolved.modelId);
    }
    return buildModelProfile({
      modelId: resolved.modelId,
      provider: resolved.provider,
      fallbackContextWindow: resolved.isLocal
        ? this.deps.config.MLX_CONTEXT_WINDOW
        : this.deps.config.DEEPSEEK_CONTEXT_WINDOW,
      fallbackMaxOutputTokens: resolved.isLocal
        ? this.deps.config.MLX_MAX_TOKENS
        : this.deps.config.DEEPSEEK_MAX_OUTPUT_TOKENS,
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

  /**
   * Resolves an explicit `/skill <name>` directive through the singleton Chat
   * Agent's native skills (listSkills/getSkill) so Agent-level inline skills and
   * Workspace SKILL.md skills share one resolution path. Only this explicit
   * turn-scoped path injects the skill body; normal turns receive only the
   * native catalog metadata.
   */
  private async resolveExplicitChatSkillPrompt(
    content: string,
    contextValues: {
      sessionId: string;
      modelTier: ChatRequestContextValues["modelTier"];
      resolved: ChatRequestContextValues["resolved"];
      pupAutoImage: boolean;
      enableTools: boolean;
      codeWorkspace?: MatrixChatWorkspaceEngine;
    },
  ): Promise<string | null> {
    const requestedName = parseSkillDirectiveName(content);
    if (!requestedName) return null;
    const requestContext = createTurnRequestContext({
      ...contextValues,
      instructions: DEFAULT_CHAT_INSTRUCTIONS,
      explicitSkillResolution: true,
    });
    // Agent skill APIs type RequestContext as unknown-keyed; runtime entries
    // still match ChatRequestContextValues.
    const agentContext = requestContext as unknown as RequestContext;
    let skill = await this.chatAgent.getSkill(requestedName, { requestContext: agentContext });
    if (!skill) {
      const listed = await this.chatAgent.listSkills({ requestContext: agentContext });
      const match = listed.find(
        (entry) => entry.name.toLowerCase() === requestedName.toLowerCase(),
      );
      if (match) {
        skill = await this.chatAgent.getSkill(match.name, { requestContext: agentContext });
      }
    }
    if (!skill) return null;
    return [
      `Explicitly Activated Chat Skill (\`${skill.name}\`):`,
      `Description: ${skill.description}`,
      "Follow these skill instructions for this turn:",
      skill.instructions?.trim() ?? "",
    ]
      .filter(Boolean)
      .join("\n");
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
    const profile = this.resolveCapabilityProfile(resolved);
    const explicitSkillPrompt =
      !pupAutoImage && !codeWorkspace
        ? await this.resolveExplicitChatSkillPrompt(input.content, {
            sessionId: session.id,
            modelTier: tier,
            resolved: { ...resolved, profile },
            pupAutoImage,
            enableTools: !pupAutoImage,
            codeWorkspace,
          }).catch(() => null)
        : null;

    const instructions = buildTurnInstructions({
      session,
      input,
      pupAutoImage,
      hasCodeWorkspace: Boolean(codeWorkspace),
      canDelegate,
      explicitTask: task,
      explicitSkillPrompt,
      delegationPolicy: this.deps.config.OPENCODE_DELEGATION,
      executorAvailable,
    });

    const managedAgent = codeWorkspace ? this.codingAgent : this.mastra.getAgent("matrixChat");

    const deadline = new TurnDeadline(this.deps.config.MLX_TIMEOUT_MS, signal);

    let delegatedTo: string | undefined;

    try {
      // MLX scheduling is applied per model inference call by the guarded
      // language model, so approvals and tool execution do not hold the lock.
      const combinedSignal = deadline.signal;
      const content =
        codeWorkspace && !task
          ? await expandCapabilities(codeWorkspace.getBasePath(), input.content)
          : input.content;
      const attachmentContent = buildUserContentWithAttachments(
        { ...input, content },
        resolved.provider,
      );
      const currentTurnInput: string | Array<{ role: "user"; content: UserContent }> =
        attachmentContent ? [{ role: "user", content: attachmentContent }] : content;

      const maxOutputTokens = this.maxOutputTokensFor(resolved, profile);
      const toolsets = await buildTurnToolsets({
        deps: {
          config: this.deps.config,
          approvalGate: this.deps.approvalGate,
          bus: this.deps.bus,
          mcpHub: this.deps.mcpHub,
        },
        session,
        input,
        assistantMessageId,
        tier,
        resolved,
        resolvedSignal: combinedSignal,
        signal,
        pupAutoImage,
        deadline,
        codeWorkspace,
        chatWorkspaceEngine: this.deps.chatWorkspaceEngine,
        task,
        canDelegate,
        executor,
        maxTools: profile.supportsTools ? profile.maxTools : 0,
        supportsTools: profile.supportsTools,
        maxToolSchemaTokens: toolSchemaTokenBudget(profile),
        onDelegated: (executorId) => {
          delegatedTo = executorId;
        },
      });

      const toolPromptShapes: Record<string, { name: string; description?: string }> = {};
      for (const [toolsetName, tools] of Object.entries(toolsets)) {
        for (const [name, tool] of Object.entries(tools ?? {})) {
          toolPromptShapes[`${toolsetName}.${name}`] = {
            name,
            description: String((tool as { description?: unknown })?.description ?? ""),
          };
        }
      }
      const contextBudget = computeContextBudget({
        profile,
        instructions,
        tools: toolPromptShapes,
        requestedMaxOutputTokens: maxOutputTokens,
      });
      const requestContext = createTurnRequestContext({
        sessionId: session.id,
        modelTier: tier,
        resolved: { ...resolved, profile },
        instructions,
        pupAutoImage,
        enableTools: !pupAutoImage,
        disableMemoryProcessors: pupAutoImage,
        codeWorkspace,
        signal,
        deadline,
        userText: content,
        contextBudget,
      });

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
        ...(!pupAutoImage ? { memory: this.deps.memoryEngine.getMemoryCallOptions(session) } : {}),
        modelSettings: {
          maxOutputTokens,
          maxRetries: resolved.isLocal ? 0 : 2,
        },
        abortSignal: combinedSignal,
        onError({ error }: { error: unknown }) {
          if (!signal?.aborted) {
            streamAdapter.streamError = error;
          }
        },
      };

      const initialResult = await managedAgent.stream(currentTurnInput, baseStreamOptions);
      const result = await consumeStreamWithApprovals({
        agent: managedAgent,
        initialResult,
        baseStreamOptions,
        streamAdapter,
        approvalGate: this.deps.approvalGate,
        mcpHub: this.deps.mcpHub,
        sessionId: session.id,
        signal,
        smoothing:
          this.deps.config.MASTRA_STREAM_SMOOTHING && !pupAutoImage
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

      const autoImageCaption = pupAutoImage ? streamAdapter.autoImageCaption : "";
      if (!signal?.aborted && autoImageCaption.length > 0) {
        await this.generatePupAutoImage(session.id, autoImageCaption, deadline);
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
