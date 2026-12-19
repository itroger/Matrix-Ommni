import type { Mastra } from "@mastra/core";
import type { Tool } from "@mastra/core/tools";
import type { ResolvedModel } from "@matrix-agent/core-infra";
import type { ModelTier, SendMessageRequest, Session } from "@matrix-agent/shared-types";
import type { TurnDeadline } from "../../engines/turn-deadline.ts";
import type { CodingExecutor } from "../../opencode/execution/coding-executor.ts";
import { toolSchemaTokenBudget } from "../context/context-budget.ts";
import type { MatrixMemoryEngine } from "../memory/mastra-memory.ts";
import type { MatrixAgentNetworkEngine } from "../network/mastra-network.ts";
import type { MatrixRagEngine } from "../rag/mastra-rag.ts";
import type { MatrixChatWorkspaceEngine } from "../workspace/mastra-workspace.ts";
import { buildMastraChatTools, type ToolPartEmitter } from "./chat-tools.ts";
import { questionTool } from "./question-tool.ts";
import { selectToolsForTurn } from "./tool-loader.ts";
import { buildTurnToolsets, type TurnToolsetDeps } from "./turn-toolsets.ts";

export type TurnTools = Record<string, Tool<any, any, any, any>>;

export interface TurnToolBuildDeps extends TurnToolsetDeps {
  memoryEngine: MatrixMemoryEngine;
  mastra: Mastra;
  ragEngine?: MatrixRagEngine;
  networkEngine?: MatrixAgentNetworkEngine;
  toolEmitter: ToolPartEmitter;
  chatWorkspaceEngine?: MatrixChatWorkspaceEngine;
}

export interface PreparedTurnTools {
  tools: TurnTools;
  toolPromptShapes: Record<string, { name: string; description?: string }>;
}

/**
 * Assembles every per-turn toolset through Mastra's native tool definitions:
 * chat tools, MCP tools, code workspace tools, and OpenCode delegation tools.
 * The selected tools are stored on the turn RequestContext so both Agent
 * singletons resolve them dynamically without engine-side tool wiring.
 */
export async function buildPreparedTurnTools(args: {
  deps: TurnToolBuildDeps;
  session: Session;
  input: SendMessageRequest;
  assistantMessageId: string;
  tier: ModelTier;
  resolved: ResolvedModel;
  resolvedSignal: AbortSignal;
  signal?: AbortSignal;
  pupAutoImage: boolean;
  deadline: TurnDeadline;
  codeWorkspace?: MatrixChatWorkspaceEngine;
  task?: string;
  canDelegate: boolean;
  executor?: CodingExecutor;
  onDelegated: (executorId: string) => void;
}): Promise<PreparedTurnTools> {
  const {
    deps,
    session,
    input,
    assistantMessageId,
    tier,
    resolved,
    pupAutoImage,
    deadline,
    codeWorkspace,
  } = args;
  const profile = resolved.profile;

  const toolsets = await buildTurnToolsets({
    deps: {
      config: deps.config,
      approvalGate: deps.approvalGate,
      bus: deps.bus,
      mcpHub: deps.mcpHub,
    },
    session,
    input,
    assistantMessageId,
    tier,
    resolved,
    resolvedSignal: args.resolvedSignal,
    signal: args.signal,
    pupAutoImage,
    deadline,
    codeWorkspace,
    chatWorkspaceEngine: deps.chatWorkspaceEngine,
    task: args.task,
    canDelegate: args.canDelegate,
    executor: args.executor,
    onDelegated: args.onDelegated,
    maxTools: profile ? (profile.supportsTools ? profile.maxTools : 0) : undefined,
    supportsTools: profile?.supportsTools,
    maxToolSchemaTokens: profile ? toolSchemaTokenBudget(profile) : undefined,
  });

  const tools: TurnTools = {};
  if (!pupAutoImage && !codeWorkspace) {
    const builtChatTools = buildMastraChatTools(
      {
        memoryEngine: deps.memoryEngine,
        mastra: deps.mastra,
        ragEngine: deps.ragEngine,
        networkEngine: deps.networkEngine,
        toolEmitter: deps.toolEmitter,
      },
      {
        sessionId: session.id,
        modelTier: tier,
        deadline,
      },
    );
    const maxTools = profile ? profile.maxTools : Object.keys(builtChatTools).length;
    Object.assign(
      tools,
      selectToolsForTurn({
        tools:
          profile?.supportsTools === false
            ? builtChatTools
            : {
                ...builtChatTools,
                question: questionTool,
              },
        query: input.content,
        mode: "chat",
        maxTools,
        supportsTools: profile?.supportsTools ?? true,
        ...(profile ? { maxToolSchemaTokens: toolSchemaTokenBudget(profile) } : {}),
      }).tools,
    );
  }

  for (const toolset of Object.values(toolsets)) {
    Object.assign(tools, toolset ?? {});
  }

  const toolPromptShapes: Record<string, { name: string; description?: string }> = {};
  for (const [name, tool] of Object.entries(tools)) {
    toolPromptShapes[name] = {
      name,
      description: String((tool as { description?: unknown })?.description ?? ""),
    };
  }

  return { tools, toolPromptShapes };
}
