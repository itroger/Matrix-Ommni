import type { Pool } from "pg";
import type { PersistedEvalRun, PersistedTelemetrySpan } from "./pgvector-types.ts";

/**
 * Creates the Mastra operational persistence tables (workflow snapshots, eval
 * runs, telemetry spans) if missing. Callers are expected to cache the result
 * (idempotent DDL, safe to re-run).
 */
export async function ensureOpsSchema(pool: Pool): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS workflow_snapshots (
      workflow_name TEXT NOT NULL,
      run_id TEXT NOT NULL,
      snapshot JSONB NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (workflow_name, run_id)
    );
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS eval_runs (
      id UUID PRIMARY KEY,
      source TEXT NOT NULL,
      session_id UUID,
      model_id TEXT,
      input_preview TEXT NOT NULL,
      output_preview TEXT NOT NULL,
      scores JSONB NOT NULL,
      details JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_eval_runs_created_at ON eval_runs (created_at DESC);
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS telemetry_spans (
      trace_id TEXT NOT NULL,
      span_id TEXT NOT NULL,
      name TEXT NOT NULL,
      status TEXT NOT NULL,
      start_time TIMESTAMPTZ NOT NULL,
      duration_ms INTEGER NOT NULL,
      attributes JSONB NOT NULL DEFAULT '{}'::jsonb,
      error_message TEXT,
      PRIMARY KEY (trace_id, span_id)
    );
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_telemetry_spans_start_time ON telemetry_spans (start_time DESC);
  `);
}

// ---------------------------------------------------------------------------
// Workflow Snapshots
// ---------------------------------------------------------------------------

export async function upsertWorkflowSnapshot(
  pool: Pool,
  workflowName: string,
  runId: string,
  snapshot: unknown,
): Promise<void> {
  await pool.query(
    `INSERT INTO workflow_snapshots (workflow_name, run_id, snapshot)
     VALUES ($1, $2, $3::jsonb)
     ON CONFLICT (workflow_name, run_id) DO UPDATE
       SET snapshot = EXCLUDED.snapshot,
           updated_at = NOW()`,
    [workflowName, runId, JSON.stringify(snapshot)],
  );
}

export async function loadWorkflowSnapshot(
  pool: Pool,
  workflowName: string,
  runId: string,
): Promise<unknown | null> {
  const { rows } = await pool.query<{ snapshot: unknown }>(
    `SELECT snapshot FROM workflow_snapshots WHERE workflow_name = $1 AND run_id = $2 LIMIT 1`,
    [workflowName, runId],
  );
  return rows[0]?.snapshot ?? null;
}

// ---------------------------------------------------------------------------
// Eval Runs
// ---------------------------------------------------------------------------

export async function insertEvalRun(
  pool: Pool,
  record: PersistedEvalRun,
): Promise<void> {
  await pool.query(
    `INSERT INTO eval_runs (id, source, session_id, model_id, input_preview, output_preview, scores, details, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9)
     ON CONFLICT (id) DO NOTHING`,
    [
      record.id,
      record.source,
      record.sessionId ?? null,
      record.modelId ?? null,
      record.inputPreview,
      record.outputPreview,
      JSON.stringify(record.scores),
      JSON.stringify(record.details ?? {}),
      record.createdAt,
    ],
  );
}

export async function getPersistedEvalSummary(
  pool: Pool,
  limit = 30,
): Promise<{
  totalRuns: number;
  averages: {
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
  recent: PersistedEvalRun[];
}> {
  const safeLimit = Math.min(Math.max(limit, 1), 100);
  const [aggRes, rowsRes] = await Promise.all([
    pool.query<{
      total: string;
      avg_rel: string | null;
      avg_comp: string | null;
      avg_safe: string | null;
      avg_faith: string | null;
      avg_halluc: string | null;
      avg_bias: string | null;
      avg_tox: string | null;
      avg_tone: string | null;
      avg_summ: string | null;
      avg_overall: string | null;
    }>(`
      SELECT
        COUNT(*)::text AS total,
        AVG((scores->>'relevancy')::float)::text AS avg_rel,
        AVG((scores->>'completeness')::float)::text AS avg_comp,
        AVG((scores->>'safety')::float)::text AS avg_safe,
        AVG((scores->>'faithfulness')::float)::text AS avg_faith,
        AVG((scores->>'hallucination')::float)::text AS avg_halluc,
        AVG((scores->>'bias')::float)::text AS avg_bias,
        AVG((scores->>'toxicity')::float)::text AS avg_tox,
        AVG((scores->>'toneConsistency')::float)::text AS avg_tone,
        AVG((scores->>'summarization')::float)::text AS avg_summ,
        AVG((scores->>'overall')::float)::text AS avg_overall
      FROM eval_runs
    `),
    pool.query(
      `SELECT * FROM eval_runs ORDER BY created_at DESC LIMIT $1`,
      [safeLimit],
    ),
  ]);

  const agg = aggRes.rows[0];
  const totalRuns = Number(agg?.total ?? 0);
  const round3 = (val: string | null | undefined) =>
    val ? Number(Number(val).toFixed(3)) : 0;
  const round3Opt = (val: string | null | undefined) =>
    val !== null && val !== undefined ? Number(Number(val).toFixed(3)) : undefined;

  return {
    totalRuns,
    averages: {
      relevancy: round3(agg?.avg_rel),
      completeness: round3(agg?.avg_comp),
      safety: round3(agg?.avg_safe),
      ...(round3Opt(agg?.avg_faith) !== undefined ? { faithfulness: round3Opt(agg?.avg_faith) } : {}),
      ...(round3Opt(agg?.avg_halluc) !== undefined ? { hallucination: round3Opt(agg?.avg_halluc) } : {}),
      ...(round3Opt(agg?.avg_bias) !== undefined ? { bias: round3Opt(agg?.avg_bias) } : {}),
      ...(round3Opt(agg?.avg_tox) !== undefined ? { toxicity: round3Opt(agg?.avg_tox) } : {}),
      ...(round3Opt(agg?.avg_tone) !== undefined ? { toneConsistency: round3Opt(agg?.avg_tone) } : {}),
      ...(round3Opt(agg?.avg_summ) !== undefined ? { summarization: round3Opt(agg?.avg_summ) } : {}),
      overall: round3(agg?.avg_overall),
    },
    recent: rowsRes.rows.map((row) => ({
      id: String(row.id),
      source: row.source as PersistedEvalRun["source"],
      sessionId: row.session_id ? String(row.session_id) : undefined,
      modelId: row.model_id ? String(row.model_id) : undefined,
      inputPreview: String(row.input_preview),
      outputPreview: String(row.output_preview),
      scores: row.scores as PersistedEvalRun["scores"],
      details: (row.details as Record<string, unknown>) ?? {},
      createdAt: new Date(String(row.created_at)).toISOString(),
    })),
  };
}

// ---------------------------------------------------------------------------
// Telemetry Spans
// ---------------------------------------------------------------------------

export async function insertTelemetrySpan(
  pool: Pool,
  span: PersistedTelemetrySpan,
): Promise<void> {
  await pool.query(
    `INSERT INTO telemetry_spans (trace_id, span_id, name, status, start_time, duration_ms, attributes, error_message)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)
     ON CONFLICT (trace_id, span_id) DO NOTHING`,
    [
      span.traceId,
      span.spanId,
      span.name,
      span.status,
      span.startTime,
      Math.round(span.durationMs),
      JSON.stringify(span.attributes ?? {}),
      span.errorMessage ?? null,
    ],
  );
}

export async function listPersistedTelemetrySpans(
  pool: Pool,
  limit = 50,
): Promise<PersistedTelemetrySpan[]> {
  const safeLimit = Math.min(Math.max(limit, 1), 200);
  const { rows } = await pool.query(
    `SELECT * FROM telemetry_spans ORDER BY start_time DESC LIMIT $1`,
    [safeLimit],
  );
  return rows.map((row) => ({
    traceId: String(row.trace_id),
    spanId: String(row.span_id),
    name: String(row.name),
    status: row.status === "error" ? "error" : "ok",
    startTime: new Date(String(row.start_time)).toISOString(),
    durationMs: Number(row.duration_ms ?? 0),
    attributes: (row.attributes as Record<string, string | number | boolean>) ?? {},
    errorMessage: row.error_message ? String(row.error_message) : undefined,
  }));
}

export async function getPersistedTelemetryStats(
  pool: Pool,
): Promise<{
  totalSpans: number;
  errorCount: number;
  avgDurationMs: number;
  byOperation: Record<string, { count: number; avgDurationMs: number; errorCount: number }>;
}> {
  const [overallRes, groupedRes] = await Promise.all([
    pool.query<{
      total: string;
      errors: string;
      avg_ms: string | null;
    }>(`
      SELECT
        COUNT(*)::text AS total,
        COUNT(*) FILTER (WHERE status = 'error')::text AS errors,
        AVG(duration_ms)::text AS avg_ms
      FROM telemetry_spans
    `),
    pool.query<{
      name: string;
      count: string;
      avg_ms: string | null;
      errors: string;
    }>(`
      SELECT
        name,
        COUNT(*)::text AS count,
        AVG(duration_ms)::text AS avg_ms,
        COUNT(*) FILTER (WHERE status = 'error')::text AS errors
      FROM telemetry_spans
      GROUP BY name
    `),
  ]);

  const byOperation: Record<string, { count: number; avgDurationMs: number; errorCount: number }> =
    {};
  for (const row of groupedRes.rows) {
    byOperation[row.name] = {
      count: Number(row.count),
      avgDurationMs: row.avg_ms ? Math.round(Number(row.avg_ms)) : 0,
      errorCount: Number(row.errors),
    };
  }

  const overall = overallRes.rows[0];
  return {
    totalSpans: Number(overall?.total ?? 0),
    errorCount: Number(overall?.errors ?? 0),
    avgDurationMs: overall?.avg_ms ? Math.round(Number(overall.avg_ms)) : 0,
    byOperation,
  };
}
