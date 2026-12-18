import type { Mastra } from "@mastra/core";
import type { MastraModelConfig } from "@mastra/core/llm";
import type { ModelRouter } from "@matrix-agent/core-infra";
import type {
  EvalAverages,
  EvalBatchItemResult,
  EvalDatasetItem,
  EvalMetricName,
} from "@matrix-agent/shared-types";
import type { MetricResult } from "../scorers/scorers.ts";

export interface MatrixEvalRunRecord {
  id: string;
  source: "chat" | "network" | "manual" | "batch";
  sessionId?: string;
  modelId?: string;
  inputPreview: string;
  outputPreview: string;
  scores: {
    relevancy: number;
    completeness: number;
    safety: number;
    faithfulness?: number;
    hallucination?: number;
    bias?: number;
    toxicity?: number;
    toneConsistency?: number;
    summarization?: number;
    overall: number;
  };
  details: Record<string, MetricResult>;
  createdAt: string;
}

export interface MatrixEvalSummary {
  totalRuns: number;
  averages: EvalAverages;
  recent: MatrixEvalRunRecord[];
}

export interface EvaluateTurnParams {
  source: "chat" | "network" | "manual" | "batch";
  input: string;
  output: string;
  context?: string;
  sourceText?: string;
  referenceTone?: string;
  groundTruth?: string;
  sessionId?: string;
  modelId?: string;
  metrics?: EvalMetricName[];
  persist?: boolean;
}

export interface EvaluateDatasetParams {
  datasetName?: string;
  items: EvalDatasetItem[];
  metrics?: EvalMetricName[];
  concurrency?: number;
  thresholds?: Record<string, number>;
  persist?: boolean;
  onItemComplete?: (item: EvalBatchItemResult) => void | Promise<void>;
}

export interface MatrixEvalsEngineOptions {
  modelRouter?: ModelRouter;
  judgeModel?: MastraModelConfig;
  defaultMetrics?: EvalMetricName[];
  /** Optional Mastra instance whose storage `scores` domain persists eval runs. */
  mastra?: Mastra;
  /** When false, automatic network/chat turns skip LLM-judge metrics. */
  backgroundEnabled?: boolean;
  /** Max concurrent local judge executions (default 1). */
  localJudgeMaxConcurrency?: number;
  /** Minimum spacing between local judge inference starts (default 0). */
  localJudgeMinIntervalMs?: number;
  /** Clip oversized judge inputs/outputs/context to this many chars. */
  judgeMaxInputChars?: number;
  /** Cap LLM-judge metrics on automatic background turns. */
  backgroundMaxLlmMetrics?: number;
}
