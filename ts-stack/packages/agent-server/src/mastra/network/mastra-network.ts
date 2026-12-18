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
  type MatrixAgentNetworkRunResult,
  NETWORK_NAME,
} from "./network-types.ts";

export type {
  AgentNetworkDeps,
  MatrixAgentNetworkRunResult,
  MatrixSpecialistAgentInfo,
} from "./network-types.ts";

/**
 * Multi-Agent Collaboration Engine powered by native Mastra supervisor agents
 * (the successor of the deprecated `AgentNetwork` primitive).
 *
 * Agent construction lives in `network-suite.ts`; stream aggregation lives in
 * `network-runner.ts`. This class keeps only the Matrix business task outcome
 * (interaction-history reporting + Mastra scorer evaluation) required by the
 * `/network/run` compatibility route and `network_collaborate` tool. Native
 * Studio/A2A execution uses `Agent.network()` directly.
 */
export class MatrixAgentNetworkEngine {
  private readonly deps: AgentNetworkDeps;
  /** Shared specialist/supervisor agent instances registered on the unified Mastra. */
  readonly agents: MatrixNetworkAgentSuite;

  constructor(deps: AgentNetworkDeps) {
    this.deps = deps;
    this.agents = createMatrixNetworkSuite(deps);
  }

  async runTask(params: {
    task: string;
    modelTier?: ModelTier;
  }): Promise<MatrixAgentNetworkRunResult> {
    const tier: ModelTier = params.modelTier ?? DEFAULT_MODEL_TIER;
    const resolved = this.deps.modelRouter.resolve(tier, "chat");
    const requestContext = createNetworkRequestContext(resolved, tier);
    const startedAt = Date.now();
    const traceId = resolveNetworkTraceId();

    const { finalAnswer, interactionHistory } = await streamNetworkTask({
      supervisor: this.agents.supervisor,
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
