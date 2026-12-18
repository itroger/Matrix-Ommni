import type { Mastra } from "@mastra/core";
import { Agent } from "@mastra/core/agent";
import type { RequestContext } from "@mastra/core/request-context";
import type { Tool } from "@mastra/core/tools";
import type { CoreConfig, ModelRouter } from "@matrix-agent/core-infra";
import { buildMatrixBackgroundTasksPrompt } from "../../background-tasks/mastra-background-tasks.ts";
import type { MatrixEvalsEngine } from "../../evals/mastra-evals.ts";
import type { MatrixGuardrailsEngine } from "../../guardrails/mastra-guardrails.ts";
import type { MatrixMemoryEngine } from "../../memory/mastra-memory.ts";
import type { MatrixAgentNetworkEngine } from "../../network/mastra-network.ts";
import type { MatrixRagEngine } from "../../rag/mastra-rag.ts";
import type { MatrixVoiceEngine } from "../../voice/mastra-voice.ts";
import type { MatrixChatWorkspaceEngine } from "../../workspace/mastra-workspace.ts";
import { toolSchemaTokenBudget } from "../context/context-budget.ts";
import { resolveTurnCapabilityProfile, resolveTurnModelSettings } from "../context/model-config.ts";
import {
  type ChatRequestContextValues,
  DEFAULT_CHAT_INSTRUCTIONS,
} from "../context/turn-context.ts";
import { buildMastraChatTools, type ToolPartEmitter } from "../tools/chat-tools.ts";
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
  mastra: Mastra;
  ragEngine?: MatrixRagEngine;
  networkEngine?: MatrixAgentNetworkEngine;
  toolEmitter: ToolPartEmitter;
}

export type MatrixChatAgent = Agent<
  "matrix-chat-assistant",
  Record<string, Tool<any, any, any, any>>,
  undefined,
  ChatRequestContextValues
>;

function requestAllowsTools(
  requestContext: RequestContext<ChatRequestContextValues> | undefined,
): boolean {
  if (!requestContext) return false;
  if (requestContext.get("pupAutoImage") || !requestContext.get("enableTools")) return false;
  const resolved = requestContext.get("resolved");
  return resolved?.profile?.supportsTools !== false;
}

/**
 * Native skills catalog/skill tools follow autonomous tool-calling capability,
 * except for programmatic explicit `/skill` lookups which resolve the same
 * Mastra Agent skills without exposing tools to the model.
 */
function requestAllowsSkills(
  requestContext: RequestContext<ChatRequestContextValues> | undefined,
): boolean {
  if (!requestContext) return false;
  if (requestContext.get("pupAutoImage")) return false;
  if (requestContext.get("explicitSkillResolution")) return true;
  return requestAllowsTools(requestContext);
}

/**
 * Creates the singleton Mastra Chat Agent. Per-turn state (model, instructions,
 * workspace, tools, processors, memory/model settings) is resolved dynamically
 * from `RequestContext` so one `Agent` instance serves all conversations and
 * structured calls.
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
      const bgPrompt = deps.backgroundTaskTools
        ? buildMatrixBackgroundTasksPrompt(deps.backgroundTaskTools)
        : "";
      if (bgPrompt) {
        parts.push(bgPrompt);
      }
      return parts.join("\n\n");
    },
    // Native Agent dynamic skills supply Matrix's runtime-registered inline
    // skills; Mastra merges them with Workspace SKILL.md discovery (agent-level
    // wins on conflicts) and injects only catalog metadata unless a skill is
    // explicitly activated. The resolver is needed because registration is
    // mutable at runtime and Chat skills must not leak into Code/image/no-tool turns.
    skills: ({ requestContext }) => {
      if (!requestContext || !requestAllowsSkills(requestContext)) return [];
      if (requestContext.get("codeWorkspace")) return [];
      return deps.chatWorkspaceEngine?.getInlineSkills() ?? [];
    },
    model: ({ requestContext }) =>
      requestContext?.get("resolved")?.model ?? deps.modelRouter.resolve("local", "chat").model,
    tools: ({ requestContext }) => {
      if (!requestContext || !requestAllowsTools(requestContext)) {
        return {};
      }
      const prepared = requestContext.get("preparedTools");
      if (prepared) {
        return prepared;
      }
      const resolved = requestContext.get("resolved") ?? deps.modelRouter.resolve("local", "chat");
      const built = buildMastraChatTools(
        {
          memoryEngine: deps.memoryEngine,
          mastra: deps.mastra,
          ragEngine: deps.ragEngine,
          networkEngine: deps.networkEngine,
          toolEmitter: deps.toolEmitter,
        },
        {
          sessionId: requestContext.get("sessionId"),
          modelTier: requestContext.get("modelTier"),
          deadline: requestContext.get("deadline"),
        },
      );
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
    defaultOptions: ({ requestContext }) => {
      const resolved = requestContext?.get("resolved") ?? deps.modelRouter.resolve("local", "chat");
      const profile =
        resolved.profile ?? resolveTurnCapabilityProfile(deps.config, deps.modelRouter, resolved);
      const session = requestContext?.get("session");
      const pupAutoImage = Boolean(requestContext?.get("pupAutoImage"));
      return {
        maxSteps: 6,
        modelSettings: resolveTurnModelSettings(deps.config, resolved, profile),
        ...(!pupAutoImage && session
          ? { memory: deps.memoryEngine.getMemoryCallOptions(session) }
          : {}),
      };
    },
    memory: deps.memoryEngine.memory,
    inputProcessors: ({ requestContext }) => {
      const pupAutoImage = Boolean(requestContext?.get("pupAutoImage"));
      const disableMemory = Boolean(requestContext?.get("disableMemoryProcessors"));
      const disableGuardrails = Boolean(requestContext?.get("disableGuardrails"));
      const resolved = requestContext?.get("resolved") ?? deps.modelRouter.resolve("local", "chat");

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
      const resolved = requestContext?.get("resolved") ?? deps.modelRouter.resolve("local", "chat");
      return deps.guardrailsEngine.buildOutputProcessors({ model: resolved.model });
    },
    ...(deps.guardrailsEngine
      ? { maxProcessorRetries: deps.guardrailsEngine.getMaxProcessorRetries() }
      : {}),
    ...(deps.evalsEngine
      ? {
          scorers: deps.evalsEngine.buildAgentScorers(deps.config.SCORERS_LIVE_SAMPLING_RATE),
        }
      : {}),
    ...(deps.voiceEngine ? { voice: deps.voiceEngine.getVoice() } : {}),
    ...(deps.chatWorkspaceEngine
      ? {
          workspace: ({ requestContext }) => {
            if (requestContext && !requestAllowsSkills(requestContext)) return undefined;
            return (
              requestContext?.get("codeWorkspace") ?? deps.chatWorkspaceEngine
            )?.getWorkspace();
          },
        }
      : {}),
  });
}
