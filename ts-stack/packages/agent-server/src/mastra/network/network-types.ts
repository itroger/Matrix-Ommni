import type { ModelRouter } from "@matrix-agent/core-infra";
import type { MatrixEvalRunRecord, MatrixEvalsEngine } from "../evals/mastra-evals.ts";
import type { MatrixMCPHub } from "../mcp/mastra-mcp.ts";
import type { MatrixMemoryEngine } from "../memory/mastra-memory.ts";
import type { MatrixRagEngine } from "../rag/mastra-rag.ts";

export interface AgentNetworkDeps {
  modelRouter: ModelRouter;
  memoryEngine?: MatrixMemoryEngine;
  mcpHub: MatrixMCPHub;
  ragEngine: MatrixRagEngine;
  evalsEngine: MatrixEvalsEngine;
}

export interface MatrixSpecialistAgentInfo {
  id: string;
  name: string;
  role: string;
  capabilities: string[];
}

export interface MatrixAgentNetworkRunResult {
  networkName: string;
  traceId: string;
  modelId: string;
  durationMs: number;
  finalAnswer: string;
  delegatedAgents: string[];
  interactionHistory: Record<string, Array<{ input: string; output: string; timestamp: string }>>;
  interactionSummary: string;
  evaluation: MatrixEvalRunRecord;
}

export const NETWORK_NAME = "matrix-collaborative-network";

export function listNetworkSpecialists(): MatrixSpecialistAgentInfo[] {
  return NETWORK_SPECIALISTS.map((specialist) => ({
    ...specialist,
    capabilities: [...specialist.capabilities],
  }));
}

export const NETWORK_SPECIALISTS: readonly MatrixSpecialistAgentInfo[] = [
  {
    id: "research-agent",
    name: "Research Agent",
    role: "知识库与长期记忆检索专家",
    capabilities: ["检索 @mastra/rag 本地文档知识库", "检索 pgvector 跨会话长期记忆与用户画像"],
  },
  {
    id: "workspace-agent",
    name: "Workspace Agent",
    role: "本机工作区与日程采集专家",
    capabilities: ["读取工作区 Git 状态", "查询今日 Apple Calendar 日程与最近 Apple Notes"],
  },
  {
    id: "writer-agent",
    name: "Writer Agent",
    role: "结构化综合与方案撰写专家",
    capabilities: ["整合多方信息为清晰的 Markdown 行动计划或技术报告", "提炼结论、优先级与风险点"],
  },
];
