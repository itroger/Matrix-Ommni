import type { Agent } from "@mastra/core/agent";
import { createCodingAgent } from "@mastra/core/coding-agent";
import type { Tool } from "@mastra/core/tools";
import type { CoreConfig, ModelRouter, ResolvedModel } from "@matrix-agent/core-infra";
import type { Session } from "@matrix-agent/shared-types";
import type { MatrixGuardrailsEngine } from "../../guardrails/mastra-guardrails.ts";
import type { MatrixMemoryEngine } from "../../memory/mastra-memory.ts";
import type { MatrixChatWorkspaceEngine } from "../../workspace/mastra-workspace.ts";
import type { ContextBudget } from "../context/context-budget.ts";
import { resolveTurnCapabilityProfile, resolveTurnModelSettings } from "../context/model-config.ts";

export interface MatrixCodingAgentDeps {
  config: CoreConfig;
  modelRouter: ModelRouter;
  memoryEngine: MatrixMemoryEngine;
  guardrailsEngine?: MatrixGuardrailsEngine;
}

/**
 * Creates the singleton Mastra Coding Agent (`createCodingAgent`) bound to the
 * shared `@mastra/memory` instance. Per-turn workspace, model, tools, memory
 * options and instructions are resolved dynamically from `RequestContext`.
 */
export function createMatrixCodingAgent(deps: MatrixCodingAgentDeps): Agent {
  return createCodingAgent({
    id: "matrix-coding",
    name: "Matrix Coding Agent",
    instructions: ({ requestContext }) =>
      String(requestContext?.get("instructions") ?? "Inspect the project before editing."),
    model: ({ requestContext }) =>
      (requestContext?.get("resolved") as ResolvedModel | undefined)?.model ??
      deps.modelRouter.resolve("local", "code").model,
    tools: ({ requestContext }) =>
      (requestContext?.get("preparedTools") as
        | Record<string, Tool<any, any, any, any>>
        | undefined) ?? {},
    defaultOptions: ({ requestContext }) => {
      const resolved =
        (requestContext?.get("resolved") as ResolvedModel | undefined) ??
        deps.modelRouter.resolve("local", "code");
      const profile =
        resolved.profile ?? resolveTurnCapabilityProfile(deps.config, deps.modelRouter, resolved);
      const session = requestContext?.get("session") as Session | undefined;
      return {
        maxSteps: 24,
        modelSettings: resolveTurnModelSettings(deps.config, resolved, profile),
        ...(session ? { memory: deps.memoryEngine.getMemoryCallOptions(session) } : {}),
      };
    },
    workspace: ({ requestContext }) =>
      (
        requestContext?.get("codeWorkspace") as MatrixChatWorkspaceEngine | undefined
      )?.getWorkspace(),
    memory: deps.memoryEngine.memory,
    inputProcessors: ({ requestContext }) => {
      const resolved =
        (requestContext?.get("resolved") as ResolvedModel | undefined) ??
        deps.modelRouter.resolve("local", "code");
      const contextBudget = requestContext?.get("contextBudget") as ContextBudget | undefined;
      return [
        ...(deps.guardrailsEngine?.buildInputProcessors({ model: resolved.model }) ?? []),
        ...deps.memoryEngine.buildInputProcessors({
          isLocal: resolved.isLocal,
          ...(contextBudget ? { tokenLimit: contextBudget.promptTokenLimit } : {}),
        }),
      ];
    },
    outputProcessors: ({ requestContext }) => {
      const resolved =
        (requestContext?.get("resolved") as ResolvedModel | undefined) ??
        deps.modelRouter.resolve("local", "code");
      return deps.guardrailsEngine?.buildOutputProcessors({ model: resolved.model }) ?? [];
    },
  });
}
