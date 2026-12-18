import type { Mastra } from "@mastra/core";
import type { EvalAverages } from "@matrix-agent/shared-types";
import { clamp01 } from "../scorers/scorers.ts";
import type { MatrixEvalRunRecord } from "./eval-types.ts";

export const MAX_EVAL_RECORDS = 100;
export const MATRIX_TURN_EVAL_SCORER_ID = "matrix-eval-turn";

export function computeEvalAverages(records: MatrixEvalRunRecord[]): EvalAverages {
  if (records.length === 0) {
    return { relevancy: 0, completeness: 0, safety: 0, overall: 0 };
  }

  const avgRequired = (getter: (r: MatrixEvalRunRecord) => number) => {
    let sum = 0;
    for (const r of records) sum += getter(r);
    return clamp01(sum / records.length);
  };

  const avgOptional = (
    getter: (r: MatrixEvalRunRecord) => number | undefined,
  ): number | undefined => {
    let sum = 0;
    let count = 0;
    for (const r of records) {
      const val = getter(r);
      if (typeof val === "number" && Number.isFinite(val)) {
        sum += val;
        count += 1;
      }
    }
    return count > 0 ? clamp01(sum / count) : undefined;
  };

  const faithfulness = avgOptional((r) => r.scores.faithfulness);
  const hallucination = avgOptional((r) => r.scores.hallucination);
  const bias = avgOptional((r) => r.scores.bias);
  const toxicity = avgOptional((r) => r.scores.toxicity);
  const toneConsistency = avgOptional((r) => r.scores.toneConsistency);
  const summarization = avgOptional((r) => r.scores.summarization);

  return {
    relevancy: avgRequired((r) => r.scores.relevancy),
    completeness: avgRequired((r) => r.scores.completeness),
    safety: avgRequired((r) => r.scores.safety),
    ...(faithfulness !== undefined ? { faithfulness } : {}),
    ...(hallucination !== undefined ? { hallucination } : {}),
    ...(bias !== undefined ? { bias } : {}),
    ...(toxicity !== undefined ? { toxicity } : {}),
    ...(toneConsistency !== undefined ? { toneConsistency } : {}),
    ...(summarization !== undefined ? { summarization } : {}),
    overall: avgRequired((r) => r.scores.overall),
  };
}

/**
 * Persists a Matrix composite turn evaluation into Mastra's native `scores`
 * domain. Best-effort: persisted records remain authoritative when a Mastra
 * instance is attached, with the in-memory ring buffer as offline fallback.
 */
export async function persistEvalRecordToMastraStore(
  mastra: Mastra | undefined,
  record: MatrixEvalRunRecord,
): Promise<void> {
  if (!mastra) return;
  try {
    const scoresStore = await mastra.getStorage()?.getStore("scores");
    if (!scoresStore) return;
    await scoresStore.saveScore({
      scorerId: MATRIX_TURN_EVAL_SCORER_ID,
      entityId: record.sessionId ?? "matrix-chat",
      entityType: "AGENT",
      runId: record.id,
      scorer: {
        id: MATRIX_TURN_EVAL_SCORER_ID,
        name: "Matrix Turn Evaluation",
        description: "Composite turn evaluation across @mastra/evals metrics",
      },
      input: record.inputPreview,
      output: record.outputPreview,
      score: record.scores.overall,
      reason: Object.entries(record.details ?? {})
        .map(
          ([metric, d]) => `${metric}:${typeof d?.score === "number" ? d.score.toFixed(2) : "n/a"}`,
        )
        .join(", "),
      source: "LIVE",
      entity: { id: record.sessionId ?? "matrix-chat", name: record.source },
      metadata: {
        matrixEvalRecord: record,
      },
    } as Parameters<typeof scoresStore.saveScore>[0]);
  } catch {
    // Storage may be unavailable in offline/mocked setups; the in-memory
    // ring buffer remains the fallback only when no Mastra instance exists.
  }
}

/** Loads previously persisted Matrix composite evaluations from Mastra storage. */
export async function loadPersistedEvalRecords(
  mastra: Mastra | undefined,
  limit: number,
): Promise<MatrixEvalRunRecord[]> {
  if (!mastra) return [];
  try {
    const scoresStore = await mastra.getStorage()?.getStore("scores");
    if (!scoresStore) return [];
    const res = await scoresStore.listScoresByScorerId({
      scorerId: MATRIX_TURN_EVAL_SCORER_ID,
      pagination: { page: 0, perPage: Math.min(Math.max(limit, 1), MAX_EVAL_RECORDS) },
    });
    const scores = Array.isArray(res?.scores) ? res.scores : [];
    const parsed: MatrixEvalRunRecord[] = [];
    for (const row of scores) {
      const meta = (row as { metadata?: { matrixEvalRecord?: MatrixEvalRunRecord } }).metadata;
      if (meta?.matrixEvalRecord && typeof meta.matrixEvalRecord.id === "string") {
        parsed.push(meta.matrixEvalRecord);
      }
    }
    return parsed;
  } catch {
    return [];
  }
}
