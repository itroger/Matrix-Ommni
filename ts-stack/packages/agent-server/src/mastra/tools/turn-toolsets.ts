import type { ToolsetsInput } from "@mastra/core/agent";
import type { CoreConfig, ResolvedModel } from "@matrix-agent/core-infra";
import type { ModelTier, SendMessageRequest, Session } from "@matrix-agent/shared-types";
import type { ApprovalGate } from "../../approval/gate.ts";
import type { SSEEventBus } from "../../bus/sse-bus.ts";
import type { TurnDeadline } from "../../engines/turn-deadline.ts";
import type { CodingExecutor } from "../../opencode/execution/coding-executor.ts";
import { createOpenCodeTools } from "../../opencode/tools/delegate.ts";
import type { MatrixMCPHub } from "../mcp/mastra-mcp.ts";
import { codingTools } from "../workspace/coding-tools.ts";
import type { MatrixChatWorkspaceEngine } from "../workspace/mastra-workspace.ts";
import { getMCPCoreTools } from "./chat-tools.ts";
import { questionTool } from "./question-tool.ts";
import { selectToolsetsForTurn } from "./tool-loader.ts";

export interface TurnToolsetDeps {
  config: CoreConfig;
  approvalGate: ApprovalGate;
  bus: SSEEventBus;
  mcpHub: MatrixMCPHub;
}

/**
 * Builds the per-turn Mastra toolsets (MCP, code workspace, OpenCode
 * delegation) and performs chat-workspace initialization if needed.
 */
export async function buildTurnToolsets(args: {
  deps: TurnToolsetDeps;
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
  chatWorkspaceEngine?: MatrixChatWorkspaceEngine;
  task?: string;
  canDelegate: boolean;
  executor?: CodingExecutor;
  onDelegated: (executorId: string) => void;
  /** Per-turn tool budget derived from the model capability profile. */
  maxTools?: number;
  supportsTools?: boolean;
  /** Optional schema token ceiling derived from the local context budget. */
  maxToolSchemaTokens?: number;
}): Promise<ToolsetsInput> {
  const { deps, session, input, codeWorkspace, task, canDelegate, executor } = args;
  const toolsets: ToolsetsInput =
    args.pupAutoImage || codeWorkspace ? {} : { mcp: filteredMCPTools(deps.mcpHub) };

  if (Object.keys(toolsets.mcp ?? {}).length === 0) {
    delete toolsets.mcp;
  }

  if (codeWorkspace && !(task && canDelegate)) {
    toolsets.project = codingTools(
      codeWorkspace.getWorkspace(),
      codeWorkspace.getBasePath(),
      session.id,
      deps.approvalGate,
      args.resolvedSignal,
      (diff) =>
        deps.bus.emit(session.id, "code.diff", {
          ...diff,
          messageId: args.assistantMessageId,
        }),
    );
  }

  if (codeWorkspace && !args.pupAutoImage && args.supportsTools !== false) {
    toolsets.interaction = {
      question: questionTool,
    };
  }

  if (canDelegate && executor && codeWorkspace) {
    toolsets.delegation = createOpenCodeTools({
      executor,
      approvalGate: deps.approvalGate,
      deadline: args.deadline,
      signal: args.resolvedSignal,
      session,
      workspaceRoot: codeWorkspace.getBasePath(),
      platform: input.platform,
      modelTier: args.tier,
      localModelId: input.localModelId,
      resolvedModel: args.resolved,
      assistantMessageId: args.assistantMessageId,
      explicitTask: task,
      onDelegated: args.onDelegated,
    });
  }

  if (!args.pupAutoImage && !codeWorkspace && args.chatWorkspaceEngine) {
    await args.chatWorkspaceEngine.ensureInitialized().catch(() => {});
  }

  if (
    args.maxTools === undefined &&
    args.supportsTools === undefined &&
    args.maxToolSchemaTokens === undefined
  ) {
    return toolsets;
  }
  return selectToolsetsForTurn({
    toolsets: toolsets as Record<string, Record<string, any>>,
    query: [args.task, input.content, input.context?.activeFilePath].filter(Boolean).join(" "),
    mode: session.mode,
    maxTools: args.maxTools ?? Number.MAX_SAFE_INTEGER,
    supportsTools: args.supportsTools,
    maxToolSchemaTokens: args.maxToolSchemaTokens,
  }) as ToolsetsInput;
}

export function filteredMCPTools(mcpHub: MatrixMCPHub) {
  return Object.fromEntries(
    Object.entries(getMCPCoreTools(mcpHub)).filter(
      ([name]) => name !== "image_generate" && name !== "image_edit",
    ),
  );
}
