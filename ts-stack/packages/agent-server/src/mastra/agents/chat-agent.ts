import { Agent } from "@mastra/core/agent";
import type { Tool } from "@mastra/core/tools";
import type { CoreConfig, ModelRouter } from "@matrix-agent/core-infra";
import { buildMatrixBackgroundTasksPrompt } from "../../background-tasks/mastra-background-tasks.ts";
import type { MatrixEvalsEngine } from "../../evals/mastra-evals.ts";
import type { MatrixGuardrailsEngine } from "../../guardrails/mastra-guardrails.ts";
import type { MatrixMemoryEngine } from "../../memory/mastra-memory.ts";
import type { MatrixVoiceEngine } from "../../voice/mastra-voice.ts";
import type { MatrixChatWorkspaceEngine } from "../../workspace/mastra-workspace.ts";
import {
  DEFAULT_CHAT_INSTRUCTIONS,
  type ChatRequestContextValues,
} from "../context/turn-context.ts";
import { toolSchemaTokenBudget } from "../context/context-budget.ts";
import { selectToolsForTurn } from "../tools/tool-loader.ts";

export interface MatrixChatAgentDeps {
  config: CoreConfig;
  modelRouter: ModelRouter;
  memoryEngine: MatrixMemoryEngine;
  evalsEngine?: MatrixEvalsEngine;
  guardrailsEngine?: MatrixGuardrailsEngine;
  voiceEngine?: MatrixVoiceEngine;
  chatWorkspaceEngine?: MatrixChatWorkspaceEngine;
  backgroundTaskTools?: readonly string[];
  buildTurnTools: (
    ctx: ChatRequestContextValues,
  ) => Record<string, Tool<any, any, any, any>>;
}

export type MatrixChatAgent = Agent<
  "matrix-chat-assistant",
  Record<string, Tool<any, any, any, any>>,
  undefined,
  ChatRequestContextValues
>;

/**
 * Creates the singleton Mastra Chat Agent. Per-turn state (model, instructions,
 * workspace, tools, processors) is resolved dynamically from `RequestContext`
 * so one `Agent` instance serves all conversations and structured calls.
 */
export function createMatrixChatAgent(deps: MatrixChatAgentDeps): MatrixChatAgent {
  return new Agent<
    "matrix-chat-assistant",
    Record<string, Tool<any, any, any, any>>,
    undefined,
    ChatRequestContextValues
  >({
    id: "matrix-chat-assistant",
    name: "matrix-chat-assistant",
    instructions: ({ requestContext }) => {
      const base = requestContext?.get("instructions") ?? DEFAULT_CHAT_INSTRUCTIONS;
      if (requestContext?.get("pupAutoImage")) {
        return base;
      }
      const parts = [base];
      const skillsAddendum = requestContext?.get("codeWorkspace")
        ? undefined
        : deps.chatWorkspaceEngine?.buildInlineSkillsPrompt();
      if (skillsAddendum) {
        parts.push(skillsAddendum);
      }
      const bgPrompt = deps.backgroundTaskTools
        ? buildMatrixBackgroundTasksPrompt(deps.backgroundTaskTools)
        : "";
      if (bgPrompt) {
        parts.push(bgPrompt);
      }
      return parts.join("\n\n");
    },
    model: ({ requestContext }) =>
      requestContext?.get("resolved")?.model ??
      deps.modelRouter.resolve("local", "chat").model,
    tools: ({ requestContext }) => {
      if (!requestContext) return {};
      if (requestContext.get("pupAutoImage") || !requestContext.get("enableTools")) {
        return {};
      }
      const resolved =
        requestContext.get("resolved") ?? deps.modelRouter.resolve("local", "chat");
      const built = deps.buildTurnTools({
        sessionId: requestContext.get("sessionId"),
        modelTier: requestContext.get("modelTier"),
        resolved,
        instructions: requestContext.get("instructions") ?? DEFAULT_CHAT_INSTRUCTIONS,
        pupAutoImage: Boolean(requestContext.get("pupAutoImage")),
        enableTools: Boolean(requestContext.get("enableTools")),
        signal: requestContext.get("signal"),
        deadline: requestContext.get("deadline"),
        userText: requestContext.get("userText"),
        contextBudget: requestContext.get("contextBudget"),
      });
      const profile = resolved.profile;
      const maxTools = profile ? profile.maxTools : Object.keys(built).length;
      return selectToolsForTurn({
        tools: built,
        query: requestContext.get("userText") ?? "",
        mode: "chat",
        maxTools,
        supportsTools: profile?.supportsTools ?? true,
        ...(profile ? { maxToolSchemaTokens: toolSchemaTokenBudget(profile) } : {}),
      }).tools;
    },
    memory: deps.memoryEngine.memory,
    inputProcessors: ({ requestContext }) => {
      const pupAutoImage = Boolean(requestContext?.get("pupAutoImage"));
      const disableMemory = Boolean(requestContext?.get("disableMemoryProcessors"));
      const disableGuardrails = Boolean(requestContext?.get("disableGuardrails"));
      const resolved =
        requestContext?.get("resolved") ?? deps.modelRouter.resolve("local", "chat");

      const guardrailProcessors =
        !pupAutoImage && !disableGuardrails && deps.guardrailsEngine
          ? deps.guardrailsEngine.buildInputProcessors({ model: resolved.model })
          : [];

      const contextBudget = requestContext?.get("contextBudget");
      const memoryProcessors =
        !pupAutoImage && !disableMemory
          ? deps.memoryEngine.buildInputProcessors({
              isLocal: resolved.isLocal,
              ...(contextBudget ? { tokenLimit: contextBudget.promptTokenLimit } : {}),
            })
          : [];

      return [...guardrailProcessors, ...memoryProcessors];
    },
    outputProcessors: ({ requestContext }) => {
      const pupAutoImage = Boolean(requestContext?.get("pupAutoImage"));
      const disableGuardrails = Boolean(requestContext?.get("disableGuardrails"));
      if (pupAutoImage || disableGuardrails || !deps.guardrailsEngine) {
        return [];
      }
      const resolved =
        requestContext?.get("resolved") ?? deps.modelRouter.resolve("local", "chat");
      return deps.guardrailsEngine.buildOutputProcessors({ model: resolved.model });
    },
    ...(deps.guardrailsEngine
      ? { maxProcessorRetries: deps.guardrailsEngine.getMaxProcessorRetries() }
      : {}),
    ...(deps.evalsEngine
      ? {
          scorers: deps.evalsEngine.buildAgentScorers(
            deps.config.SCORERS_LIVE_SAMPLING_RATE,
          ),
        }
      : {}),
    ...(deps.voiceEngine ? { voice: deps.voiceEngine.getVoice() } : {}),
    ...(deps.chatWorkspaceEngine
      ? {
          workspace: ({ requestContext }) =>
            (requestContext?.get("codeWorkspace") ?? deps.chatWorkspaceEngine)?.getWorkspace(),
        }
      : {}),
  });
}
