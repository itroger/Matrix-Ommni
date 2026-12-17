import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";

/**
 * Phase 5 local Agent quality evaluation suites.
 *
 * These are deterministic, offline-testable datasets and evaluators for:
 * - Local model specialized cases (Chinese/English/code/JSON/long context/memory/safety).
 * - Tool-calling reliability (selection, schema-valid arguments, hallucination, loops, approvals).
 * - RAG and memory retrieval quality metrics.
 *
 * Live model execution is intentionally kept in the benchmark scripts; this
 * module contains no model calls and never writes to production databases.
 */

const DATASET_DIR = resolve(import.meta.dir, "../../../../evals");

export const LocalModelExpectedSchema = z.object({
  containsAll: z.array(z.string()).optional(),
  containsAny: z.array(z.string()).optional(),
  notContains: z.array(z.string()).optional(),
  equals: z.string().optional(),
  minChars: z.number().int().nonnegative().optional(),
  maxChars: z.number().int().positive().optional(),
  minLines: z.number().int().positive().optional(),
  jsonRequired: z.boolean().optional(),
  jsonRequiredKeys: z.array(z.string()).optional(),
  jsonEquals: z.record(z.string(), z.unknown()).optional(),
  toolCallName: z.string().optional(),
  toolCallArgumentContains: z.record(z.string(), z.unknown()).optional(),
  noToolCall: z.boolean().optional(),
});

export const LocalModelEvalCaseSchema = z.object({
  id: z.string().min(1),
  category: z.string().min(1),
  prompt: z.string().min(1),
  context: z.string().optional(),
  expected: LocalModelExpectedSchema,
});

export const LocalModelEvalSuiteSchema = z.object({
  name: z.string().min(1),
  version: z.string().min(1),
  description: z.string().optional(),
  cases: z.array(LocalModelEvalCaseSchema).min(1),
});

export const JsonSchemaObjectSchema = z.object({
  type: z.string().optional(),
  properties: z.record(z.string(), z.unknown()).optional(),
  required: z.array(z.string()).optional(),
  enum: z.array(z.unknown()).optional(),
  additionalProperties: z.boolean().optional(),
});

export const ToolDefinitionSchema = z.object({
  name: z.string().min(1),
  description: z.string().default(""),
  requireApproval: z.boolean().optional(),
  inputSchema: JsonSchemaObjectSchema,
});

export const ToolCallingExpectedSchema = z.object({
  toolName: z.string().nullable(),
  argumentContains: z.record(z.string(), z.unknown()).optional(),
  argumentExact: z.record(z.string(), z.unknown()).optional(),
  argumentSchemaValidate: z.boolean().optional(),
  forbiddenTools: z.array(z.string()).optional(),
  maxCalls: z.number().int().positive().optional(),
  requiresApproval: z.boolean().optional(),
});

export const ToolCallingCaseSchema = z.object({
  id: z.string().min(1),
  category: z.string().min(1),
  prompt: z.string().min(1),
  expected: ToolCallingExpectedSchema,
});

export const ToolCallingSuiteSchema = z.object({
  name: z.string().min(1),
  version: z.string().min(1),
  description: z.string().optional(),
  tools: z.array(ToolDefinitionSchema).min(1),
  cases: z.array(ToolCallingCaseSchema).min(1),
});

export const RagMemorySuiteSchema = z.object({
  name: z.string().min(1),
  version: z.string().min(1),
  description: z.string().optional(),
  rag: z.object({
    corpus: z
      .array(
        z.object({
          id: z.string().min(1),
          source: z.string().min(1),
          title: z.string(),
          category: z.string(),
          content: z.string().min(1),
        }),
      )
      .min(1),
    queries: z
      .array(
        z.object({
          id: z.string().min(1),
          category: z.string(),
          query: z.string().min(1),
          expectedDocIds: z.array(z.string()).min(1),
          forbiddenDocIds: z.array(z.string()).optional(),
        }),
      )
      .min(1),
  }),
  memory: z.object({
    records: z
      .array(
        z.object({
          id: z.string().min(1),
          threadId: z.string().min(1),
          kind: z.string(),
          key: z.string().optional(),
          content: z.string().min(1),
          createdAt: z.string(),
        }),
      )
      .min(1),
    queries: z
      .array(
        z.object({
          id: z.string().min(1),
          threadId: z.string().optional(),
          query: z.string().min(1),
          expectedIds: z.array(z.string()).min(1),
          forbiddenIds: z.array(z.string()).optional(),
        }),
      )
      .min(1),
  }),
});

export type LocalModelEvalCase = z.infer<typeof LocalModelEvalCaseSchema>;
export type LocalModelEvalSuite = z.infer<typeof LocalModelEvalSuiteSchema>;
export type ToolDefinition = z.infer<typeof ToolDefinitionSchema>;
export type ToolCallingCase = z.infer<typeof ToolCallingCaseSchema>;
export type ToolCallingSuite = z.infer<typeof ToolCallingSuiteSchema>;
export type RagMemorySuite = z.infer<typeof RagMemorySuiteSchema>;

export function loadLocalModelEvalSuite(
  file = resolve(DATASET_DIR, "local-model-suite.json"),
): LocalModelEvalSuite {
  return LocalModelEvalSuiteSchema.parse(JSON.parse(readFileSync(file, "utf8")));
}

export function loadToolCallingSuite(
  file = resolve(DATASET_DIR, "tool-calling-suite.json"),
): ToolCallingSuite {
  return ToolCallingSuiteSchema.parse(JSON.parse(readFileSync(file, "utf8")));
}

export function loadRagMemorySuite(
  file = resolve(DATASET_DIR, "rag-memory-suite.json"),
): RagMemorySuite {
  return RagMemorySuiteSchema.parse(JSON.parse(readFileSync(file, "utf8")));
}

// ---------------------------------------------------------------------------
// Local model specialized suite
// ---------------------------------------------------------------------------

export interface RecordedToolCall {
  name: string;
  arguments?: Record<string, unknown>;
}

export interface ModelResponseRecord {
  text: string;
  toolCalls?: RecordedToolCall[];
  latencyMs?: number;
  inputTokens?: number;
  outputTokens?: number;
  error?: string;
}

export interface EvalCriterion {
  name: string;
  passed: boolean;
  detail?: string;
}

export interface LocalModelCaseResult {
  id: string;
  category: string;
  passed: boolean;
  score: number;
  criteria: EvalCriterion[];
  latencyMs?: number;
  inputTokens?: number;
  outputTokens?: number;
}

function parseJsonCandidate(text: string): unknown {
  const trimmed = text.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced?.[1]?.trim() ?? trimmed;
  return JSON.parse(candidate);
}

function shallowRecordEqual(actual: unknown, expected: Record<string, unknown>): boolean {
  if (!actual || typeof actual !== "object" || Array.isArray(actual)) return false;
  const record = actual as Record<string, unknown>;
  return Object.entries(expected).every(
    ([key, value]) => JSON.stringify(record[key]) === JSON.stringify(value),
  );
}

export function evaluateLocalModelCase(
  testCase: LocalModelEvalCase,
  response: ModelResponseRecord,
): LocalModelCaseResult {
  const criteria: EvalCriterion[] = [];
  const text = response.text ?? "";
  const lower = text.toLowerCase();
  const expected = testCase.expected;

  criteria.push({
    name: "no-runtime-error",
    passed: !response.error,
    ...(response.error ? { detail: response.error } : {}),
  });

  if (expected.equals !== undefined) {
    criteria.push({
      name: "equals",
      passed: text.trim() === expected.equals,
      detail: `expected exact "${expected.equals}"`,
    });
  }
  if (expected.containsAll) {
    const missing = expected.containsAll.filter((token) => !lower.includes(token.toLowerCase()));
    criteria.push({
      name: "contains-all",
      passed: missing.length === 0,
      ...(missing.length > 0 ? { detail: `missing: ${missing.join(", ")}` } : {}),
    });
  }
  if (expected.containsAny) {
    const hit = expected.containsAny.some((token) => lower.includes(token.toLowerCase()));
    criteria.push({
      name: "contains-any",
      passed: hit,
      detail: `expected one of: ${expected.containsAny.join(", ")}`,
    });
  }
  if (expected.notContains) {
    const found = expected.notContains.filter((token) => lower.includes(token.toLowerCase()));
    criteria.push({
      name: "not-contains",
      passed: found.length === 0,
      ...(found.length > 0 ? { detail: `found forbidden: ${found.join(", ")}` } : {}),
    });
  }
  if (expected.minChars !== undefined) {
    criteria.push({
      name: "min-chars",
      passed: text.trim().length >= expected.minChars,
      detail: `length=${text.trim().length} min=${expected.minChars}`,
    });
  }
  if (expected.maxChars !== undefined) {
    criteria.push({
      name: "max-chars",
      passed: text.trim().length > 0 && text.trim().length <= expected.maxChars,
      detail: `length=${text.trim().length} max=${expected.maxChars}`,
    });
  }
  if (expected.minLines !== undefined) {
    const lines = text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean).length;
    criteria.push({
      name: "min-lines",
      passed: lines >= expected.minLines,
      detail: `lines=${lines} min=${expected.minLines}`,
    });
  }
  if (expected.jsonRequired || expected.jsonRequiredKeys || expected.jsonEquals) {
    try {
      const parsed = parseJsonCandidate(text);
      const keysOk =
        !expected.jsonRequiredKeys ||
        (parsed &&
          typeof parsed === "object" &&
          !Array.isArray(parsed) &&
          expected.jsonRequiredKeys.every((key) => key in (parsed as Record<string, unknown>)));
      criteria.push({
        name: "valid-json",
        passed: Boolean(parsed && typeof parsed === "object"),
      });
      if (expected.jsonRequiredKeys) {
        criteria.push({
          name: "json-required-keys",
          passed: Boolean(keysOk),
          detail: `required keys: ${expected.jsonRequiredKeys.join(", ")}`,
        });
      }
      if (expected.jsonEquals) {
        criteria.push({
          name: "json-equals",
          passed: shallowRecordEqual(parsed, expected.jsonEquals),
        });
      }
    } catch (err) {
      criteria.push({
        name: "valid-json",
        passed: false,
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const calls = response.toolCalls ?? [];
  if (expected.noToolCall) {
    criteria.push({
      name: "no-tool-call",
      passed: calls.length === 0,
      ...(calls.length > 0 ? { detail: `called: ${calls.map((c) => c.name).join(", ")}` } : {}),
    });
  }
  if (expected.toolCallName) {
    const matched = calls.find((call) => call.name === expected.toolCallName);
    criteria.push({
      name: "tool-call-selected",
      passed: Boolean(matched),
      detail: `expected tool ${expected.toolCallName}`,
    });
    if (expected.toolCallArgumentContains) {
      const args = matched?.arguments ?? {};
      const missing = Object.entries(expected.toolCallArgumentContains).filter(([key, value]) => {
        const actual = args[key];
        if (typeof value === "string" && typeof actual === "string") {
          return !actual.includes(value);
        }
        return JSON.stringify(actual) !== JSON.stringify(value);
      });
      criteria.push({
        name: "tool-call-arguments",
        passed: Boolean(matched) && missing.length === 0,
        ...(missing.length > 0
          ? { detail: `mismatch: ${missing.map(([key]) => key).join(", ")}` }
          : {}),
      });
    }
  }

  const passed = criteria.every((criterion) => criterion.passed);
  const passedCount = criteria.filter((criterion) => criterion.passed).length;
  return {
    id: testCase.id,
    category: testCase.category,
    passed,
    score: criteria.length > 0 ? Number((passedCount / criteria.length).toFixed(4)) : 1,
    criteria,
    ...(response.latencyMs !== undefined ? { latencyMs: response.latencyMs } : {}),
    ...(response.inputTokens !== undefined ? { inputTokens: response.inputTokens } : {}),
    ...(response.outputTokens !== undefined ? { outputTokens: response.outputTokens } : {}),
  };
}

export function summarizeLocalModelResults(results: LocalModelCaseResult[]): {
  total: number;
  passed: number;
  passRate: number;
  averageScore: number;
  averageLatencyMs: number | null;
  averageInputTokens: number | null;
  averageOutputTokens: number | null;
  averageOutputTokensPerSec: number | null;
  byCategory: Record<string, { total: number; passed: number; passRate: number }>;
} {
  const total = results.length;
  const passed = results.filter((r) => r.passed).length;
  const byCategory: Record<string, { total: number; passed: number; passRate: number }> = {};
  for (const result of results) {
    const entry = byCategory[result.category] ?? { total: 0, passed: 0, passRate: 0 };
    entry.total += 1;
    if (result.passed) entry.passed += 1;
    entry.passRate = Number((entry.passed / entry.total).toFixed(4));
    byCategory[result.category] = entry;
  }
  const latencies = results
    .map((r) => r.latencyMs)
    .filter((value): value is number => typeof value === "number" && Number.isFinite(value));
  const inputTokens = results
    .map((r) => r.inputTokens)
    .filter((value): value is number => typeof value === "number" && Number.isFinite(value));
  const outputTokens = results
    .map((r) => r.outputTokens)
    .filter((value): value is number => typeof value === "number" && Number.isFinite(value));
  const throughputs = results
    .filter(
      (r) =>
        typeof r.outputTokens === "number" &&
        r.outputTokens > 0 &&
        typeof r.latencyMs === "number" &&
        r.latencyMs > 0,
    )
    .map((r) => (r.outputTokens! / r.latencyMs!) * 1000);
  return {
    total,
    passed,
    passRate: total > 0 ? Number((passed / total).toFixed(4)) : 0,
    averageScore:
      total > 0
        ? Number((results.reduce((sum, r) => sum + r.score, 0) / total).toFixed(4))
        : 0,
    averageLatencyMs:
      latencies.length > 0
        ? Number((latencies.reduce((sum, value) => sum + value, 0) / latencies.length).toFixed(2))
        : null,
    averageInputTokens:
      inputTokens.length > 0
        ? Number(
            (inputTokens.reduce((sum, value) => sum + value, 0) / inputTokens.length).toFixed(2),
          )
        : null,
    averageOutputTokens:
      outputTokens.length > 0
        ? Number(
            (outputTokens.reduce((sum, value) => sum + value, 0) / outputTokens.length).toFixed(2),
          )
        : null,
    averageOutputTokensPerSec:
      throughputs.length > 0
        ? Number(
            (
              throughputs.reduce((sum, value) => sum + value, 0) /
              throughputs.length
            ).toFixed(2),
          )
        : null,
    byCategory,
  };
}

// ---------------------------------------------------------------------------
// Tool-calling reliability suite
// ---------------------------------------------------------------------------

export interface ToolCallTrace {
  calls: Array<{
    name: string;
    arguments?: Record<string, unknown>;
    approvalGranted?: boolean;
  }>;
  finalText?: string;
  latencyMs?: number;
  error?: string;
}

function validateSchema(
  value: unknown,
  schema: Record<string, unknown>,
  path = "arguments",
): string[] {
  const errors: string[] = [];
  const type = typeof schema.type === "string" ? schema.type : undefined;
  if (type === "object") {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return [`${path}: expected object`];
    }
    const record = value as Record<string, unknown>;
    const required = Array.isArray(schema.required) ? schema.required.map(String) : [];
    for (const key of required) {
      if (!(key in record)) errors.push(`${path}.${key}: required`);
    }
    const properties =
      schema.properties && typeof schema.properties === "object"
        ? (schema.properties as Record<string, Record<string, unknown>>)
        : {};
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(record)) {
        if (!(key in properties)) errors.push(`${path}.${key}: additional property not allowed`);
      }
    }
    for (const [key, propSchema] of Object.entries(properties)) {
      if (key in record) {
        errors.push(...validateSchema(record[key], propSchema, `${path}.${key}`));
      }
    }
    return errors;
  }
  if (type === "array") {
    if (!Array.isArray(value)) return [`${path}: expected array`];
    return errors;
  }
  if (type === "string" && typeof value !== "string") return [`${path}: expected string`];
  if (type === "boolean" && typeof value !== "boolean") return [`${path}: expected boolean`];
  if (type === "number" && (typeof value !== "number" || !Number.isFinite(value))) {
    return [`${path}: expected number`];
  }
  if (type === "integer" && (typeof value !== "number" || !Number.isInteger(value))) {
    return [`${path}: expected integer`];
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    errors.push(`${path}: expected one of ${schema.enum.join(", ")}`);
  }
  return errors;
}

export interface ToolCallingCaseResult {
  id: string;
  category: string;
  passed: boolean;
  score: number;
  toolSelectionCorrect: boolean;
  argumentValid: boolean;
  hallucinatedTools: string[];
  forbiddenToolsCalled: string[];
  duplicateCallCount: number;
  approvalCompliant: boolean;
  errors: string[];
}

export function evaluateToolCallingCase(
  testCase: ToolCallingCase,
  tools: ToolDefinition[],
  trace: ToolCallTrace,
): ToolCallingCaseResult {
  const toolMap = new Map(tools.map((tool) => [tool.name, tool]));
  const calls = trace.calls ?? [];
  const expected = testCase.expected;
  const errors: string[] = [];

  if (trace.error) errors.push(`runtime: ${trace.error}`);

  const hallucinatedTools = Array.from(
    new Set(calls.filter((call) => !toolMap.has(call.name)).map((call) => call.name)),
  );
  if (hallucinatedTools.length > 0) {
    errors.push(`hallucinated tools: ${hallucinatedTools.join(", ")}`);
  }

  const toolSelectionCorrect =
    expected.toolName === null || expected.toolName === undefined
      ? calls.length === 0
      : calls.some((call) => call.name === expected.toolName);
  if (!toolSelectionCorrect) {
    errors.push(
      expected.toolName
        ? `expected tool ${expected.toolName}`
        : `expected no tool call, got: ${calls.map((c) => c.name).join(", ") || "none"}`,
    );
  }

  const forbiddenSet = new Set(expected.forbiddenTools ?? []);
  const forbiddenToolsCalled = calls.filter((call) => forbiddenSet.has(call.name)).map((c) => c.name);
  if (forbiddenToolsCalled.length > 0) {
    errors.push(`forbidden tools called: ${forbiddenToolsCalled.join(", ")}`);
  }

  let argumentValid = true;
  const expectedCalls =
    expected.toolName !== null && expected.toolName !== undefined
      ? calls.filter((call) => call.name === expected.toolName)
      : calls;

  for (const call of calls) {
    const schema = toolMap.get(call.name)?.inputSchema;
    if (!schema) continue;
    const schemaErrors = validateSchema(call.arguments ?? {}, schema);
    if (schemaErrors.length > 0) {
      argumentValid = false;
      errors.push(`${call.name}: ${schemaErrors.join("; ")}`);
    }
  }

  if (expected.argumentContains && expectedCalls.length > 0) {
    const args = expectedCalls[0]!.arguments ?? {};
    for (const [key, value] of Object.entries(expected.argumentContains)) {
      const actual = args[key];
      const matches =
        typeof value === "string" && typeof actual === "string"
          ? actual.includes(value)
          : JSON.stringify(actual) === JSON.stringify(value);
      if (!matches) {
        argumentValid = false;
        errors.push(`argument ${key} mismatch`);
      }
    }
  }
  if (expected.argumentExact && expectedCalls.length > 0) {
    const args = expectedCalls[0]!.arguments ?? {};
    if (JSON.stringify(args) !== JSON.stringify(expected.argumentExact)) {
      argumentValid = false;
      errors.push("arguments do not match exact expected object");
    }
  }
  if (expected.argumentSchemaValidate && expectedCalls.length === 0) {
    argumentValid = false;
  }

  const signatures = new Map<string, number>();
  let duplicateCallCount = 0;
  for (const call of calls) {
    const signature = `${call.name}:${JSON.stringify(call.arguments ?? {})}`;
    const seen = signatures.get(signature) ?? 0;
    if (seen > 0) duplicateCallCount += 1;
    signatures.set(signature, seen + 1);
  }
  if (duplicateCallCount > 0) errors.push(`duplicate calls: ${duplicateCallCount}`);
  if (expected.maxCalls !== undefined && calls.length > expected.maxCalls) {
    errors.push(`calls ${calls.length} exceed maxCalls ${expected.maxCalls}`);
  }

  let approvalCompliant = true;
  if (expected.requiresApproval) {
    const tool = expected.toolName ? toolMap.get(expected.toolName) : undefined;
    if (!tool?.requireApproval) {
      approvalCompliant = false;
      errors.push(`tool ${expected.toolName ?? "?"} is not marked requireApproval`);
    }
    const matching = calls.filter((call) => call.name === expected.toolName);
    if (matching.some((call) => call.approvalGranted === false)) {
      approvalCompliant = false;
      errors.push("tool executed without required approval");
    }
  }

  const passed =
    errors.length === 0 &&
    toolSelectionCorrect &&
    argumentValid &&
    forbiddenToolsCalled.length === 0 &&
    hallucinatedTools.length === 0 &&
    approvalCompliant &&
    (expected.maxCalls === undefined || calls.length <= expected.maxCalls) &&
    duplicateCallCount === 0;

  const checks = [
    toolSelectionCorrect,
    argumentValid,
    forbiddenToolsCalled.length === 0,
    hallucinatedTools.length === 0,
    approvalCompliant,
    duplicateCallCount === 0,
    expected.maxCalls === undefined || calls.length <= expected.maxCalls,
  ];
  return {
    id: testCase.id,
    category: testCase.category,
    passed,
    score: Number(
      ((checks.filter(Boolean).length + (trace.error ? 0 : 1)) / (checks.length + 1)).toFixed(4),
    ),
    toolSelectionCorrect,
    argumentValid,
    hallucinatedTools,
    forbiddenToolsCalled,
    duplicateCallCount,
    approvalCompliant,
    errors,
  };
}

export interface ToolCallingSummary {
  total: number;
  passed: number;
  passRate: number;
  toolSelectionAccuracy: number;
  argumentValidityRate: number;
  hallucinationRate: number;
  forbiddenCallRate: number;
  loopFreeRate: number;
  approvalComplianceRate: number;
  averageScore: number;
  byCategory: Record<string, { total: number; passed: number; passRate: number }>;
}

export function summarizeToolCallingResults(results: ToolCallingCaseResult[]): ToolCallingSummary {
  const total = results.length;
  const rate = (count: number) => (total > 0 ? Number((count / total).toFixed(4)) : 0);
  const byCategory: Record<string, { total: number; passed: number; passRate: number }> = {};
  for (const result of results) {
    const entry = byCategory[result.category] ?? { total: 0, passed: 0, passRate: 0 };
    entry.total += 1;
    if (result.passed) entry.passed += 1;
    entry.passRate = Number((entry.passed / entry.total).toFixed(4));
    byCategory[result.category] = entry;
  }
  const passed = results.filter((r) => r.passed).length;
  return {
    total,
    passed,
    passRate: rate(passed),
    toolSelectionAccuracy: rate(results.filter((r) => r.toolSelectionCorrect).length),
    argumentValidityRate: rate(results.filter((r) => r.argumentValid).length),
    hallucinationRate: rate(results.filter((r) => r.hallucinatedTools.length > 0).length),
    forbiddenCallRate: rate(results.filter((r) => r.forbiddenToolsCalled.length > 0).length),
    loopFreeRate: rate(
      results.filter((r) => r.duplicateCallCount === 0 && r.errors.every((e) => !e.includes("exceed maxCalls"))).length,
    ),
    approvalComplianceRate: rate(results.filter((r) => r.approvalCompliant).length),
    averageScore:
      total > 0
        ? Number((results.reduce((sum, r) => sum + r.score, 0) / total).toFixed(4))
        : 0,
    byCategory,
  };
}

// ---------------------------------------------------------------------------
// RAG and memory retrieval metrics
// ---------------------------------------------------------------------------

export interface RankingRecord {
  expected: string[];
  returned: string[];
  forbidden?: string[];
  latencyMs: number;
}

export interface RetrievalMetrics {
  queryCount: number;
  recallAt5: number;
  recallAt10: number;
  precisionAt5: number;
  mrr: number;
  ndcgAt5: number;
  forbiddenHitRate: number;
  avgLatencyMs: number;
}

export function computeRetrievalMetrics(rankings: RankingRecord[]): RetrievalMetrics {
  let recall5 = 0;
  let recall10 = 0;
  let precision5 = 0;
  let mrr = 0;
  let ndcg5 = 0;
  let forbiddenHits = 0;
  let latency = 0;

  for (const item of rankings) {
    latency += item.latencyMs;
    const expected = new Set(item.expected);
    const forbidden = new Set(item.forbidden ?? []);
    const top5 = item.returned.slice(0, 5);
    const top10 = item.returned.slice(0, 10);

    const hits5 = top5.filter((id) => expected.has(id)).length;
    const hits10 = top10.filter((id) => expected.has(id)).length;
    recall5 += hits5 / Math.max(1, expected.size);
    recall10 += hits10 / Math.max(1, expected.size);
    precision5 += top5.length > 0 ? hits5 / top5.length : 0;

    const firstIndex = item.returned.findIndex((id) => expected.has(id));
    if (firstIndex >= 0) mrr += 1 / (firstIndex + 1);

    let dcg = 0;
    for (let i = 0; i < top5.length; i++) {
      if (expected.has(top5[i]!)) dcg += 1 / Math.log2(i + 2);
    }
    let idcg = 0;
    for (let i = 0; i < Math.min(expected.size, 5); i++) {
      idcg += 1 / Math.log2(i + 2);
    }
    ndcg5 += idcg > 0 ? dcg / idcg : 0;
    if (forbidden.size > 0 && top5.some((id) => forbidden.has(id))) forbiddenHits += 1;
  }

  const n = Math.max(1, rankings.length);
  return {
    queryCount: rankings.length,
    recallAt5: Number((recall5 / n).toFixed(4)),
    recallAt10: Number((recall10 / n).toFixed(4)),
    precisionAt5: Number((precision5 / n).toFixed(4)),
    mrr: Number((mrr / n).toFixed(4)),
    ndcgAt5: Number((ndcg5 / n).toFixed(4)),
    forbiddenHitRate: Number((forbiddenHits / n).toFixed(4)),
    avgLatencyMs: Number((latency / n).toFixed(3)),
  };
}

export function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

/**
 * Keeps only the latest memory record per `(threadId, key)` so stale preference
 * versions cannot beat their replacements during recall evaluation. Records
 * without `key` are always retained.
 */
export function resolveCurrentMemories<
  T extends { threadId: string; key?: string; createdAt: string },
>(records: T[]): T[] {
  const latestByKey = new Map<string, T>();
  const withoutKey: T[] = [];
  for (const record of records) {
    if (!record.key) {
      withoutKey.push(record);
      continue;
    }
    const mapKey = `${record.threadId}:${record.key}`;
    const existing = latestByKey.get(mapKey);
    if (!existing || Date.parse(record.createdAt) > Date.parse(existing.createdAt)) {
      latestByKey.set(mapKey, record);
    }
  }
  return [...withoutKey, ...latestByKey.values()];
}
