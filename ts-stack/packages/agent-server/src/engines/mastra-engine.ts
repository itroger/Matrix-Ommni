import { Agent } from "@mastra/core/agent";
import { jsonSchema, streamText, tool, type CoreTool } from "ai";
import type { SendMessageRequest, Session } from "@matrix-agent/shared-types";
import {
  sanitizeConversationHistory,
  type CoreConfig,
  type MCPRegistry,
  type ModelRouter,
  type PgVectorStore,
} from "@matrix-agent/core-infra";
import type { ApprovalGate } from "../approval/gate.ts";
import type { MemoryBridge } from "../bridge/memory-bridge.ts";
import type { SSEEventBus } from "../bus/sse-bus.ts";

export interface MastraEngineDeps {
  config: CoreConfig;
  modelRouter: ModelRouter;
  store: PgVectorStore;
  mcpRegistry: MCPRegistry;
  approvalGate: ApprovalGate;
  memoryBridge: MemoryBridge;
  bus: SSEEventBus;
}

/**
 * Chat Mode Engine powered by Mastra.
 * Handles daily assistant tasks, long-term memory retrieval, workflows,
 * and Apple ecosystem MCP tools (Notes, Calendar, Reminders).
 */
export class MastraChatEngine {
  private readonly deps: MastraEngineDeps;

  constructor(deps: MastraEngineDeps) {
    this.deps = deps;
  }

  async handleMessage(
    session: Session,
    input: SendMessageRequest,
    assistantMessageId: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const tier = input.modelTier ?? session.modelTier;
    const resolved = this.deps.modelRouter.resolve(tier, "chat");

    const memoryContext = await this.deps.memoryBridge.getPromptContext(session.id, "chat");
    const history = await this.deps.store.listMessages(session.id, 30);

    const mcpToolDefs = this.deps.mcpRegistry.listTools();
    const aiTools: Record<string, CoreTool> = {};
    for (const def of mcpToolDefs) {
      // OpenAI/MLX/Gateway function names must match ^[a-zA-Z0-9_-]+$
      const safeName = def.name.replace(/[^a-zA-Z0-9_-]/g, "_");
      aiTools[safeName] = tool({
        description: def.description,
        parameters: jsonSchema<Record<string, unknown>>(
          (def.inputSchema && Object.keys(def.inputSchema).length > 0
            ? def.inputSchema
            : { type: "object", properties: {} }) as Parameters<typeof jsonSchema>[0],
        ),
        execute: async (args) => {
          return this.executeMCPTool(session.id, def.name, args ?? {});
        },
      });
    }

    const systemPrompt = [
      "You are Matrix Agent in Chat Mode (powered by Mastra).",
      "Be concise, helpful, and directly invoke the available macOS/MCP tools whenever the user asks to open Chrome, search the web, open an app, check Calendar, manage Notes, or inspect Git status.",
      "Do NOT say you cannot open browsers or apps—use the provided tools immediately.",
      memoryContext,
      input.context?.activeApp
        ? `[Active macOS Context] App: ${input.context.activeApp}${
            input.context.selectedText ? `\nSelected Text:\n${input.context.selectedText}` : ""
          }`
        : "",
    ]
      .filter(Boolean)
      .join("\n\n");

    // Instantiate a Mastra Agent bound to the resolved Vercel AI SDK model
    const agent = new Agent({
      name: "omni-chat-assistant",
      instructions: systemPrompt,
      model: resolved.model,
    });

    this.deps.bus.emit(session.id, "message.started", {
      messageId: assistantMessageId,
      engine: "mastra",
      modelId: resolved.modelId,
    });

    let fullText = "";

    await this.deps.modelRouter.executeWithGuard(
      resolved,
      `mastra:chat:${session.id}`,
      async () => {
        let streamError: unknown = null;

        const timeoutSignal = AbortSignal.timeout(this.deps.config.MLX_TIMEOUT_MS);
        const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
        const sanitizedMessages = sanitizeConversationHistory(history);

        // Stream via Vercel AI SDK fullStream with live MCP tool calling (maxSteps: 5)
        const result = streamText({
          model: agent.model as typeof resolved.model,
          system: systemPrompt,
          messages: sanitizedMessages,
          tools: aiTools,
          maxSteps: 5,
          maxTokens: this.deps.config.MLX_MAX_TOKENS,
          maxRetries: resolved.isLocal ? 0 : 2,
          abortSignal: combinedSignal,
          onError({ error }) {
            if (!signal?.aborted) {
              streamError = error;
            }
          },
        });

        try {
          for await (const part of result.fullStream) {
            if (signal?.aborted) break;
            if (part.type === "text-delta") {
              fullText += part.textDelta;
              this.deps.bus.emit(session.id, "message.delta", {
                messageId: assistantMessageId,
                delta: part.textDelta,
              });
            } else if (part.type === "reasoning") {
              this.deps.bus.emit(session.id, "message.delta", {
                messageId: assistantMessageId,
                delta: "",
                reasoningDelta: part.textDelta,
              });
            } else if (part.type === "error") {
              if (!signal?.aborted) {
                streamError = part.error;
              }
              break;
            }
          }
        } catch (err) {
          if (!signal?.aborted) {
            streamError = err;
          }
        }

        if (streamError && !signal?.aborted) {
          throw streamError instanceof Error ? streamError : new Error(String(streamError));
        }

        const rawUsage = await result.usage.catch(() => undefined);
        const validUsage =
          rawUsage &&
          Number.isFinite(rawUsage.promptTokens) &&
          Number.isFinite(rawUsage.completionTokens)
            ? {
                promptTokens: Math.max(0, Math.trunc(rawUsage.promptTokens)),
                completionTokens: Math.max(0, Math.trunc(rawUsage.completionTokens)),
              }
            : undefined;

        if (fullText.trim().length > 0) {
          await this.deps.store.appendMessage({
            sessionId: session.id,
            role: "assistant",
            mode: "chat",
            platform: input.platform,
            content: fullText,
            metadata: {
              engine: "mastra",
              modelId: resolved.modelId,
              provider: resolved.provider,
            },
          });
        }

        this.deps.bus.emit(session.id, "message.completed", {
          messageId: assistantMessageId,
          content: fullText,
          engine: "mastra",
          modelId: resolved.modelId,
          usage: validUsage,
        });
      },
      { priority: "high" },
    );
  }

  /**
   * Executes an MCP tool with ApprovalGate enforcement for medium/high risk AppleScript actions.
   */
  async executeMCPTool(sessionId: string, toolName: string, args: Record<string, unknown>): Promise<unknown> {
    const tool = this.deps.mcpRegistry.getTool(toolName);
    if (!tool) {
      throw new Error(`Unknown MCP tool: ${toolName}`);
    }

    const callId = crypto.randomUUID();
    this.deps.bus.emit(sessionId, "tool.call", {
      callId,
      engine: "mastra",
      toolName,
      args,
    });

    const { approved } = await this.deps.approvalGate.requireApproval({
      sessionId,
      engine: "mastra",
      toolName,
      riskLevel: tool.riskLevel,
      summary: `Chat Mode requested MCP tool "${toolName}"`,
      payload: args,
    });

    if (!approved) {
      const deniedResult = { denied: true, reason: "User denied or approval timed out" };
      this.deps.bus.emit(sessionId, "tool.result", {
        callId,
        engine: "mastra",
        toolName,
        ok: false,
        result: deniedResult,
      });
      return deniedResult;
    }

    const result = await this.deps.mcpRegistry.invokeTool(toolName, args);
    this.deps.bus.emit(sessionId, "tool.result", {
      callId,
      engine: "mastra",
      toolName,
      ok: true,
      result,
    });
    return result;
  }
}
