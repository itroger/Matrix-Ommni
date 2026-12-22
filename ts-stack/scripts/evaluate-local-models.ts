#!/usr/bin/env bun
/**
 * Local Model Specialized Evaluation Suite runner (Phase 5).
 *
 * Modes:
 *   bun run ts-stack/scripts/evaluate-local-models.ts --json
 *     Validate the dataset and print coverage (no model required).
 *   bun run ts-stack/scripts/evaluate-local-models.ts --outputs outputs.json --json
 *     Score recorded responses: {"<caseId>": {text, toolCalls?, latencyMs?}}.
 *   bun run ts-stack/scripts/evaluate-local-models.ts --live --json
 *     Run each case against the configured local MLX OpenAI-compatible server.
 */

import { readFileSync } from "node:fs";
import {
  evaluateLocalModelCase,
  loadLocalModelEvalSuite,
  loadToolCallingSuite,
  type ModelResponseRecord,
  summarizeLocalModelResults,
} from "../packages/agent-server/src/mastra/evals/local-quality-suites.ts";
import { loadCoreConfig } from "../packages/core-infra/src/index.ts";

function parseArgs(argv: string[]) {
  const outputsIndex = argv.indexOf("--outputs");
  return {
    live: argv.includes("--live"),
    json: argv.includes("--json"),
    outputsPath: outputsIndex >= 0 ? argv[outputsIndex + 1] : undefined,
  };
}

function buildMessages(
  prompt: string,
  context: string | undefined,
): Array<{ role: "system" | "user"; content: string }> {
  const messages: Array<{ role: "system" | "user"; content: string }> = [];
  if (context) {
    messages.push({ role: "system", content: `Reference context:\n${context}` });
  }
  messages.push({ role: "user", content: prompt });
  return messages;
}

async function callLocalModel(args: {
  baseUrl: string;
  model: string;
  messages: Array<{ role: "system" | "user"; content: string }>;
  tools?: Array<Record<string, unknown>>;
}): Promise<ModelResponseRecord> {
  const startedAt = performance.now();
  try {
    const response = await fetch(`${args.baseUrl.replace(/\/+$/, "")}/responses`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer mlx-local" },
      body: JSON.stringify({
        model: args.model,
        input: args.messages,
        temperature: 0.2,
        max_output_tokens: 1024,
        ...(args.tools && args.tools.length > 0 ? { tools: args.tools, tool_choice: "auto" } : {}),
      }),
      signal: AbortSignal.timeout(120_000),
    });
    if (!response.ok) {
      return {
        text: "",
        error: `HTTP ${response.status}`,
        latencyMs: performance.now() - startedAt,
      };
    }
    const payload = (await response.json()) as {
      output_text?: string;
      output?: Array<{
        type?: string;
        name?: string;
        arguments?: string;
        content?: Array<{ type?: string; text?: string }>;
      }>;
      usage?: { input_tokens?: number; output_tokens?: number };
    };
    const outputItems = payload.output ?? [];
    const text =
      typeof payload.output_text === "string"
        ? payload.output_text
        : outputItems
            .filter((item) => item.type === "message")
            .flatMap((item) => item.content ?? [])
            .filter((part) => part.type === "output_text" && typeof part.text === "string")
            .map((part) => part.text ?? "")
            .join("");
    const toolCalls = outputItems
      .filter((item) => item.type === "function_call" && item.name)
      .map((call) => {
        let parsed: Record<string, unknown> = {};
        try {
          parsed = JSON.parse(call.arguments ?? "{}") as Record<string, unknown>;
        } catch {
          parsed = { __raw: call.arguments ?? "" };
        }
        return { name: String(call.name), arguments: parsed };
      });
    return {
      text,
      toolCalls,
      latencyMs: Number((performance.now() - startedAt).toFixed(2)),
      ...(payload.usage?.input_tokens !== undefined
        ? { inputTokens: payload.usage.input_tokens }
        : {}),
      ...(payload.usage?.output_tokens !== undefined
        ? { outputTokens: payload.usage.output_tokens }
        : {}),
    };
  } catch (err) {
    return {
      text: "",
      error: err instanceof Error ? err.message : String(err),
      latencyMs: Number((performance.now() - startedAt).toFixed(2)),
    };
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const suite = loadLocalModelEvalSuite();
  const categoryCounts: Record<string, number> = {};
  for (const testCase of suite.cases) {
    categoryCounts[testCase.category] = (categoryCounts[testCase.category] ?? 0) + 1;
  }

  if (args.outputsPath) {
    const raw = JSON.parse(readFileSync(args.outputsPath, "utf8")) as
      | Record<string, ModelResponseRecord>
      | Array<{ id: string } & ModelResponseRecord>;
    const byId = Array.isArray(raw)
      ? Object.fromEntries(raw.map((entry) => [entry.id, entry]))
      : raw;
    const results = suite.cases.map((testCase) =>
      evaluateLocalModelCase(testCase, byId[testCase.id] ?? { text: "", error: "missing output" }),
    );
    const summary = summarizeLocalModelResults(results);
    const report = {
      mode: "recorded-outputs",
      suite: suite.name,
      liveMeasured: false,
      summary,
      results,
    };
    if (args.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(
        `Local model suite (${suite.name}): ${summary.passed}/${summary.total} passed (${summary.passRate})`,
      );
      for (const result of results) {
        console.log(
          `- [${result.passed ? "PASS" : "FAIL"}] ${result.id} (${result.category}) score=${result.score}`,
        );
        if (!result.passed) {
          for (const criterion of result.criteria.filter((c) => !c.passed)) {
            console.log(`    ${criterion.name}: ${criterion.detail ?? "failed"}`);
          }
        }
      }
    }
    return;
  }

  if (args.live) {
    const config = loadCoreConfig();
    const toolSuite = loadToolCallingSuite();
    const tools = toolSuite.tools.map((tool) => ({
      type: "function",
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.inputSchema,
      },
    }));
    const results = [];
    for (const testCase of suite.cases) {
      const response = await callLocalModel({
        baseUrl: config.MLX_BASE_URL,
        model: config.MLX_DEFAULT_MODEL,
        messages: buildMessages(testCase.prompt, testCase.context),
        tools: testCase.category === "tool-selection" ? tools : undefined,
      });
      results.push(evaluateLocalModelCase(testCase, response));
    }
    const summary = summarizeLocalModelResults(results);
    const report = {
      mode: "live-local-mlx",
      suite: suite.name,
      model: config.MLX_DEFAULT_MODEL,
      liveMeasured: true,
      summary,
      results,
    };
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  const report = {
    mode: "dataset-validation",
    suite: suite.name,
    version: suite.version,
    caseCount: suite.cases.length,
    categories: categoryCounts,
    uniqueIds: new Set(suite.cases.map((c) => c.id)).size === suite.cases.length,
    liveMeasured: false,
    note: "Run with --live (local MLX server) or --outputs <recorded.json> to score model responses.",
  };
  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(
      `Validated ${suite.name}: ${report.caseCount} cases across ${Object.keys(categoryCounts).length} categories.`,
    );
  }
}

await main();
