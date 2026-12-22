#!/usr/bin/env bun
/**
 * Tool Calling Reliability Evaluation Suite runner (Phase 5).
 *
 * Modes:
 *   bun run ts-stack/scripts/evaluate-tool-calling.ts --json
 *     Validate the dataset, verify dynamic tool-loader discoverability and
 *     suite/tool consistency (offline, deterministic).
 *   bun run ts-stack/scripts/evaluate-tool-calling.ts --traces traces.json --json
 *     Score recorded traces: {"<caseId>": {calls:[{name,arguments}], finalText?}}.
 *   bun run ts-stack/scripts/evaluate-tool-calling.ts --live --json
 *     Request tool calls from the configured local MLX server and score them.
 */

import { readFileSync } from "node:fs";
import {
  evaluateToolCallingCase,
  loadToolCallingSuite,
  summarizeToolCallingResults,
  type ToolCallTrace,
} from "../packages/agent-server/src/mastra/evals/local-quality-suites.ts";
import {
  selectToolsForTurn,
  type ToolSelectionResult,
} from "../packages/agent-server/src/mastra/tools/tool-loader.ts";
import { loadCoreConfig } from "../packages/core-infra/src/index.ts";

function parseArgs(argv: string[]) {
  const tracesIndex = argv.indexOf("--traces");
  return {
    live: argv.includes("--live"),
    json: argv.includes("--json"),
    tracesPath: tracesIndex >= 0 ? argv[tracesIndex + 1] : undefined,
  };
}

function buildTraceFromOpenAiChoice(payload: unknown): ToolCallTrace {
  const message = (
    payload as {
      choices?: Array<{
        message?: {
          content?: string | null;
          tool_calls?: Array<{ function?: { name?: string; arguments?: string } }>;
        };
      }>;
    }
  ).choices?.[0]?.message;
  const calls = (message?.tool_calls ?? [])
    .filter((call) => call.function?.name)
    .map((call) => {
      let args: Record<string, unknown> = {};
      try {
        args = JSON.parse(call.function?.arguments ?? "{}") as Record<string, unknown>;
      } catch {
        args = { __raw: call.function?.arguments ?? "" };
      }
      return { name: String(call.function?.name), arguments: args };
    });
  return {
    calls,
    ...(typeof message?.content === "string" ? { finalText: message.content } : {}),
  };
}

async function liveTrace(args: {
  baseUrl: string;
  model: string;
  prompt: string;
  tools: Array<Record<string, unknown>>;
}): Promise<ToolCallTrace> {
  const startedAt = performance.now();
  try {
    const response = await fetch(`${args.baseUrl.replace(/\/+$/, "")}/responses`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer mlx-local" },
      body: JSON.stringify({
        model: args.model,
        input: args.prompt,
        tools: args.tools,
        tool_choice: "auto",
        temperature: 0,
        max_output_tokens: 512,
      }),
      signal: AbortSignal.timeout(120_000),
    });
    if (!response.ok) {
      return {
        calls: [],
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
    };
    const outputItems = payload.output ?? [];
    const calls = outputItems
      .filter((item) => item.type === "function_call" && item.name)
      .map((item) => {
        let parsed: Record<string, unknown> = {};
        try {
          parsed = JSON.parse(item.arguments ?? "{}") as Record<string, unknown>;
        } catch {
          parsed = { __raw: item.arguments ?? "" };
        }
        return { name: String(item.name), arguments: parsed };
      });
    const text =
      typeof payload.output_text === "string"
        ? payload.output_text
        : outputItems
            .filter((item) => item.type === "message")
            .flatMap((item) => item.content ?? [])
            .filter((part) => part.type === "output_text" && typeof part.text === "string")
            .map((part) => part.text ?? "")
            .join("");
    return {
      calls,
      ...(text ? { text } : {}),
      latencyMs: Number((performance.now() - startedAt).toFixed(2)),
    };
  } catch (err) {
    return {
      calls: [],
      error: err instanceof Error ? err.message : String(err),
      latencyMs: Number((performance.now() - startedAt).toFixed(2)),
    };
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const suite = loadToolCallingSuite();
  const toolNames = new Set(suite.tools.map((tool) => tool.name));
  const dummyTools = Object.fromEntries(
    suite.tools.map((tool) => [
      tool.name,
      {
        id: tool.name,
        description: tool.description,
      } satisfies ToolSelectionResult["tools"][string],
    ]),
  );
  const discoverability = suite.cases
    .filter((c) => c.expected.toolName !== null)
    .map((testCase) => {
      const selection = selectToolsForTurn({
        tools: dummyTools,
        query: testCase.prompt,
        mode: "chat",
        maxTools: 4,
        alwaysInclude: [testCase.expected.toolName!],
      });
      return {
        caseId: testCase.id,
        expectedTool: testCase.expected.toolName!,
        selected: selection.selectedNames.includes(testCase.expected.toolName!),
      };
    });
  const datasetChecks = {
    uniqueIds: new Set(suite.cases.map((c) => c.id)).size === suite.cases.length,
    allExpectedToolsDefined: suite.cases.every(
      (c) => c.expected.toolName === null || toolNames.has(c.expected.toolName),
    ),
    hasNoToolCases: suite.cases.some((c) => c.expected.toolName === null),
    hasHallucinationCases: suite.cases.some((c) => c.category === "hallucination"),
    hasApprovalCases: suite.cases.some((c) => c.expected.requiresApproval),
    dynamicLoaderRecall:
      discoverability.length > 0
        ? Number(
            (
              discoverability.filter((entry) => entry.selected).length / discoverability.length
            ).toFixed(4),
          )
        : 1,
  };

  if (args.tracesPath) {
    const raw = JSON.parse(readFileSync(args.tracesPath, "utf8")) as
      | Record<string, ToolCallTrace>
      | Array<{ id: string } & ToolCallTrace>;
    const byId = Array.isArray(raw)
      ? Object.fromEntries(raw.map((entry) => [entry.id, entry]))
      : raw;
    const results = suite.cases.map((testCase) =>
      evaluateToolCallingCase(
        testCase,
        suite.tools,
        byId[testCase.id] ?? { calls: [], error: "missing trace" },
      ),
    );
    const summary = summarizeToolCallingResults(results);
    const report = {
      mode: "recorded-traces",
      suite: suite.name,
      liveMeasured: false,
      datasetChecks,
      summary,
      results,
    };
    if (args.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(
        `Tool-calling suite (${suite.name}): ${summary.passed}/${summary.total} passed (${summary.passRate})`,
      );
      console.log(
        `selection=${summary.toolSelectionAccuracy} args=${summary.argumentValidityRate} hallucination=${summary.hallucinationRate} approval=${summary.approvalComplianceRate}`,
      );
      for (const result of results) {
        if (!result.passed) {
          console.log(`- [FAIL] ${result.id}: ${result.errors.join("; ")}`);
        }
      }
    }
    return;
  }

  if (args.live) {
    const config = loadCoreConfig();
    const tools = suite.tools.map((tool) => ({
      type: "function",
      function: { name: tool.name, description: tool.description, parameters: tool.inputSchema },
    }));
    const results = [];
    for (const testCase of suite.cases) {
      const trace = await liveTrace({
        baseUrl: config.MLX_BASE_URL,
        model: config.MLX_DEFAULT_MODEL,
        prompt: testCase.prompt,
        tools,
      });
      results.push(evaluateToolCallingCase(testCase, suite.tools, trace));
    }
    const summary = summarizeToolCallingResults(results);
    const report = {
      mode: "live-local-mlx",
      suite: suite.name,
      model: config.MLX_DEFAULT_MODEL,
      liveMeasured: true,
      datasetChecks,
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
    toolCount: suite.tools.length,
    categories: Array.from(new Set(suite.cases.map((c) => c.category))),
    datasetChecks,
    discoverability,
    liveMeasured: false,
    note: "Run with --traces <recorded.json> or --live (local MLX server) to score tool-calling traces.",
  };
  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(
      `Validated ${suite.name}: ${report.caseCount} cases, dynamic loader recall=${datasetChecks.dynamicLoaderRecall}`,
    );
  }
}

await main();
