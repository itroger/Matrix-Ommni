import type { Mastra } from "@mastra/core";
import type { Agent } from "@mastra/core/agent";
import {
  createDurableAgent,
  isDurableAgent,
  type DurableAgent,
} from "@mastra/core/agent/durable";
import {
  AgentController,
  askUserTool,
  assignTaskIds,
  defaultDisplayState,
} from "@mastra/core/agent-controller";
import {
  createTimeoutAbortSignal,
  isMastraTimeoutError,
  loop,
  runChecks,
} from "@mastra/core/loop";
import {
  isToolLoopAgentLike,
  toolLoopAgentToMastraAgent,
} from "@mastra/core/tool-loop-agent";

export {
  AgentController,
  askUserTool,
  assignTaskIds,
  createDurableAgent,
  createTimeoutAbortSignal,
  defaultDisplayState,
  isDurableAgent,
  isMastraTimeoutError,
  isToolLoopAgentLike,
  loop,
  runChecks,
  toolLoopAgentToMastraAgent,
};

export interface MatrixDurableLoopEngineDeps {
  mastra: Mastra;
}

export interface DurableStreamSummary {
  runId: string;
  agentId: string;
  text: string;
}

/**
 * Wraps Mastra's durable execution, tool-loop adaptation, and goal-checked loop
 * primitives (`@mastra/core/agent/durable`, `@mastra/core/tool-loop-agent`,
 * `@mastra/core/loop`, `@mastra/core/agent-controller`).
 */
export class MatrixDurableLoopEngine {
  private readonly mastra: Mastra;
  private readonly durableAgents = new Map<string, DurableAgent>();

  constructor(deps: MatrixDurableLoopEngineDeps) {
    this.mastra = deps.mastra;
  }

  /**
   * Returns (or lazily creates) a `DurableAgent` wrapper around any registered
   * Mastra agent, inheriting `mastra.getServerCache()` for resumable streams.
   */
  getOrCreateDurableAgent(agentId: string): DurableAgent {
    const existing = this.durableAgents.get(agentId);
    if (existing) return existing;

    const baseAgent = this.mastra.getAgent(agentId);
    const durable = isDurableAgent(baseAgent)
      ? (baseAgent as unknown as DurableAgent)
      : createDurableAgent({
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          agent: baseAgent as any,
          cache: this.mastra.getServerCache(),
        });
    durable.__registerMastra(this.mastra);
    this.durableAgents.set(agentId, durable);
    return durable;
  }

  /**
   * Executes a durable stream run for `agentId`, persisting chunks to Mastra's
   * server cache so disconnected clients can resume without missing events.
   */
  async runDurable(agentId: string, prompt: string): Promise<DurableStreamSummary> {
    const durable = this.getOrCreateDurableAgent(agentId);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const streamResult = await (durable as any).stream(prompt);
    try {
      const text = await streamResult.output.text;
      return {
        runId: String(streamResult.runId ?? ""),
        agentId,
        text: typeof text === "string" ? text : String(text ?? ""),
      };
    } finally {
      if (typeof streamResult.cleanup === "function") {
        await Promise.resolve(streamResult.cleanup()).catch(() => {});
      }
    }
  }

  /**
   * Adapts an AI SDK `ToolLoopAgent`-like object into a native Mastra `Agent`
   * and registers it onto the unified `Mastra` instance.
   */
  adaptToolLoopAgent(candidate: unknown, id?: string): Agent {
    if (!isToolLoopAgentLike(candidate)) {
      throw new Error("Provided object does not satisfy ToolLoopAgentLike contract");
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const agent = toolLoopAgentToMastraAgent(candidate as any, id ? { fallbackName: id } : undefined) as unknown as Agent;
    this.mastra.addAgent(agent, id ?? agent.id);
    return agent;
  }

  getStatus() {
    return {
      engines: [
        "@mastra/core/agent/durable",
        "@mastra/core/agent-controller",
        "@mastra/core/tool-loop-agent",
        "@mastra/core/loop",
      ],
      durableAgents: Array.from(this.durableAgents.keys()),
      controllerPrimitives: ["AgentController", "askUserTool", "assignTaskIds"],
    };
  }
}
