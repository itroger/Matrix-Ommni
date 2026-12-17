import type { Agent } from "@mastra/core/agent";
import { DEFAULT_MODEL_TIER, type ModelTier } from "@matrix-agent/shared-types";
import {
  resolveNetworkTraceId,
  streamNetworkTask,
  summarizeInteractionHistory,
} from "./network-runner.ts";
import {
  createMatrixNetworkSuite,
  createNetworkRequestContext,
  type MatrixNetworkAgentSuite,
} from "./network-suite.ts";
import {
  type AgentNetworkDeps,
  type AgentNetworkRunResult,
  NETWORK_NAME,
  NETWORK_SPECIALISTS,
  type SpecialistAgentInfo,
} from "./network-types.ts";

export type {
  AgentNetworkDeps,
  AgentNetworkRunResult,
  SpecialistAgentInfo,
} from "./network-types.ts";

/**
 * Multi-Agent Collaboration Engine powered by native Mastra supervisor agents
 * (the successor of the deprecated `AgentNetwork` primitive).
 *
 * Agent construction lives in `network-suite.ts`; stream aggregation lives in
 * `network-runner.ts`. This class wires them to the unified Mastra runtime and
 * evaluates final output via Mastra scorers. All Matrix-specific behavior here
 * is supervisor routing + interaction-history reporting for the custom Network
 * API; Studio/A2A execution uses native `Agent.network()`.
 */
export class MatrixAgentNetworkEngine {
  private readonly deps: AgentNetworkDeps;
  private suite?: MatrixNetworkAgentSuite;

  constructor(deps: AgentNetworkDeps) {
    this.deps = deps;
  }

  listSpecialists(): SpecialistAgentInfo[] {
    return NETWORK_SPECIALISTS.map((specialist) => ({
      ...specialist,
      capabilities: [...specialist.capabilities],
    }));
  }

  private getOrCreateAgentSuite(): MatrixNetworkAgentSuite {
    if (!this.suite) {
      this.suite = createMatrixNetworkSuite(this.deps);
    }
    return this.suite;
  }

  /**
   * Returns the singleton specialist & supervisor agents for registration on the
   * unified `Mastra` instance so Studio, A2A, and runtime executions share the
   * exact same agent instances.
   */
  getStudioAgents(_tier: ModelTier = DEFAULT_MODEL_TIER): Record<string, Agent> {
    const { researchAgent, workspaceAgent, writerAgent, supervisor } = this.getOrCreateAgentSuite();
    return {
      researchAgent: researchAgent as unknown as Agent,
      workspaceAgent: workspaceAgent as unknown as Agent,
      writerAgent: writerAgent as unknown as Agent,
      networkSupervisor: supervisor as unknown as Agent,
    };
  }

  /**
   * Invokes Mastra v1's native `Agent.network()` routing loop directly on the
   * singleton supervisor agent.
   */
  async runNativeNetwork(params: {
    task: string;
    modelTier?: ModelTier;
    maxSteps?: number;
    threadId?: string;
    resourceId?: string;
  }) {
    const tier: ModelTier = params.modelTier ?? DEFAULT_MODEL_TIER;
    const resolved = this.deps.modelRouter.resolve(tier, "chat");
    const requestContext = createNetworkRequestContext(resolved, tier);
    const { supervisor } = this.getOrCreateAgentSuite();

    // The resolved model is guarded per inference call, so network tool calls
    // do not keep the local MLX lock held.
    return supervisor.network(params.task, {
      maxSteps: params.maxSteps ?? 12,
      requestContext,
      ...(params.threadId
        ? {
            memory: {
              thread: params.threadId,
              resource: params.resourceId ?? "matrix-user",
            },
          }
        : {}),
    });
  }

  async runTask(params: { task: string; modelTier?: ModelTier }): Promise<AgentNetworkRunResult> {
    const tier: ModelTier = params.modelTier ?? DEFAULT_MODEL_TIER;
    const resolved = this.deps.modelRouter.resolve(tier, "chat");
    const requestContext = createNetworkRequestContext(resolved, tier);
    const { supervisor } = this.getOrCreateAgentSuite();
    const startedAt = Date.now();
    const traceId = resolveNetworkTraceId();

    const { finalAnswer, interactionHistory } = await streamNetworkTask({
      supervisor,
      task: params.task,
      requestContext,
    });

    const { delegatedAgents, interactionSummary } = summarizeInteractionHistory(interactionHistory);
    const evaluation = await this.deps.evalsEngine.evaluateTurn({
      source: "network",
      input: params.task,
      output: finalAnswer,
      context: interactionSummary,
      modelId: resolved.modelId,
    });

    return {
      networkName: NETWORK_NAME,
      traceId,
      modelId: resolved.modelId,
      durationMs: Date.now() - startedAt,
      finalAnswer,
      delegatedAgents,
      interactionHistory,
      interactionSummary,
      evaluation,
    };
  }
}
