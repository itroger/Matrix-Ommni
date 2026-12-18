import { describe, expect, test } from "bun:test";
import type { Tool } from "@mastra/core/tools";
import type { MastraEmbeddingModel, MastraVector, VectorFilter } from "@mastra/core/vector";
import {
  extractModelMetadata,
  loadCoreConfig,
  MLXSerialQueue,
  ModelRouter,
  type RagSearchResult,
  resolveModelProfile,
} from "@matrix-agent/core-infra";
import { MatrixEvalsEngine } from "../src/mastra/evals/mastra-evals.ts";
import { fuseDualPathRRF } from "../src/mastra/rag/hybrid-retrieval.ts";
import { MatrixRagEngine } from "../src/mastra/rag/mastra-rag.ts";
import { searchPgVectorLexical } from "../src/mastra/rag/rag-lexical-pg.ts";
import { selectToolsetsForTurn, selectToolsForTurn } from "../src/mastra/tools/tool-loader.ts";

function hit(id: string, content: string, similarity: number): RagSearchResult {
  return {
    chunkId: id,
    documentId: id,
    source: `docs/${id}.md`,
    title: id,
    docType: "text",
    chunkIndex: 0,
    content,
    similarity,
    metadata: {},
  };
}

function fakeTools(descriptions: Record<string, string>) {
  return Object.fromEntries(
    Object.entries(descriptions).map(([name, description]) => [
      name,
      { id: name, description } as unknown as Tool<any, any, any, any>,
    ]),
  );
}

describe("Phase 6 local model effect improvements", () => {
  test("model capability awareness parses rich /models metadata and applies env overrides", async () => {
    const metadata = extractModelMetadata(
      {
        data: [
          {
            id: "custom-local",
            architecture: { input_modalities: ["text", "image", "audio"] },
            capabilities: {
              tools: true,
              temperature: false,
              vision: true,
              audio: true,
              reasoning: true,
              structured_output: false,
              tool_call_format: "prompted",
            },
          },
        ],
      },
      "custom-local",
    );
    expect(metadata).toMatchObject({
      supportsVision: true,
      supportsAudio: true,
      supportsReasoning: true,
      supportsStructuredOutput: false,
      toolCallFormat: "prompted",
      supportsTemperature: false,
    });
    const profile = resolveModelProfile({
      modelId: "custom-local",
      provider: "mlx",
      metadata,
    });
    expect(profile.supportsVision).toBe(true);
    expect(profile.supportsTemperature).toBe(false);
    expect(profile.toolCallFormat).toBe("prompted");
    expect(profile.source).toBe("provider");

    const config = loadCoreConfig({
      MODEL_PROFILE_OVERRIDES_JSON: JSON.stringify({
        "*": { maxTools: 3, contextWindow: 49_152 },
      }),
    });
    const router = new ModelRouter(config);
    const resolved = router.resolve("local", "chat");
    expect(resolved.profile?.maxTools).toBe(3);
    expect(resolved.profile?.contextWindow).toBe(49_152);
    expect(resolved.profile?.source).toBe("override");
  });

  test("dynamic tool selection supports CJK description matching and schema-token budgeting", () => {
    const tools = fakeTools({
      memory_save_fact: "Save fact",
      custom_calendar_tool: "创建一个日程安排",
      other_tool: "unrelated helper",
      third_tool: "another unrelated helper",
    });
    const cjk = selectToolsForTurn({
      tools,
      query: "帮我安排明天的会议日程",
      mode: "chat",
      maxTools: 4,
    });
    expect(cjk.selectedNames).toContain("custom_calendar_tool");

    const budgeted = selectToolsForTurn({
      tools,
      query: "帮我安排明天的会议日程",
      mode: "chat",
      maxTools: 5,
      maxToolSchemaTokens: 245,
    });
    expect(budgeted.selectedNames[0]).toBe("memory_save_fact");
    expect(budgeted.selectedNames).toContain("custom_calendar_tool");
    expect(budgeted.selectedNames.length).toBeLessThan(4);

    const toolsetBudget = selectToolsetsForTurn({
      toolsets: {
        mcp: fakeTools({ a_tool: "alpha", b_tool: "beta" }),
        project: fakeTools({ project_edit: "edit file", project_lsp: "lsp" }),
      },
      query: "edit file alpha",
      mode: "code",
      maxTools: 4,
      maxToolSchemaTokens: 240,
    });
    const names = Object.values(toolsetBudget).flatMap((toolset) => Object.keys(toolset));
    expect(names).toContain("project_edit");
  });

  test("true dual-path hybrid RRF includes a lexical-only hit outside vector candidates", async () => {
    const vectorOnly = hit("v1", "unrelated dense vector neighbor", 0.9);
    const lexicalOnly = hit("l1", "Error MLX_QUEUE_TIMEOUT in src/rag/mastra-rag.ts", 0.82);
    const fused = fuseDualPathRRF(
      [vectorOnly],
      [{ ...lexicalOnly, metadata: { hybrid: { lexicalScore: 0.82 } } }],
      "src/rag/mastra-rag.ts MLX_QUEUE_TIMEOUT",
    );
    expect(fused.map((r) => r.chunkId)).toContain("l1");
    const lexicalMeta = fused.find((r) => r.chunkId === "l1")?.metadata.hybrid as {
      retrievedBy?: string[];
      lexicalRank?: number | null;
    };
    expect(lexicalMeta.retrievedBy).toEqual(["lexical"]);
    expect(lexicalMeta.lexicalRank).toBe(1);

    const embedder: MastraEmbeddingModel<string> = {
      specificationVersion: "v2",
      provider: "mock",
      modelId: "mock-8d",
      maxEmbeddingsPerCall: 32,
      supportsParallelCalls: true,
      async doEmbed({ values }) {
        return { embeddings: values.map(() => [1, 0, 0, 0, 0, 0, 0, 0]) };
      },
    };
    const vectorStore = {
      async createIndex() {},
      async query() {
        return [
          {
            id: "v1",
            score: 0.92,
            metadata: {
              text: "unrelated dense neighbor",
              documentId: "v1",
              source: "docs/v1.md",
              title: "v1",
            },
          },
        ];
      },
    } as unknown as MastraVector<VectorFilter>;
    let lexicalQueries = 0;
    const engine = new MatrixRagEngine({} as never, {
      mastraEmbedder: embedder,
      dimension: 8,
      vectorStore,
      lexicalSearch: async ({ query }) => {
        lexicalQueries += 1;
        expect(query).toContain("MLX_QUEUE_TIMEOUT");
        return [
          {
            ...hit("l1", "Error MLX_QUEUE_TIMEOUT in src/rag/mastra-rag.ts", 0.8),
            metadata: { hybrid: { lexicalScore: 0.8 } },
          },
        ];
      },
    });
    const results = await engine.query({
      query: "src/rag/mastra-rag.ts MLX_QUEUE_TIMEOUT",
      topK: 2,
    });
    expect(lexicalQueries).toBe(1);
    expect(results.map((r) => r.chunkId)).toContain("l1");
  });

  test("PostgreSQL lexical leg queries metadata with escaped patterns and safe filters", async () => {
    let capturedSql = "";
    let capturedValues: unknown[] = [];
    const result = await searchPgVectorLexical({
      indexName: "matrix_rag_chunks",
      query: "src/rag/mastra-rag.ts MLX_QUEUE_TIMEOUT",
      topK: 5,
      filter: { docType: "markdown", "bad-key": "ignored" },
      sourcePrefix: "docs/",
      pool: {
        async query(sql, values) {
          capturedSql = sql;
          capturedValues = values ?? [];
          return {
            rows: [
              {
                id: "l1",
                metadata: {
                  text: "MLX_QUEUE_TIMEOUT in src/rag/mastra-rag.ts",
                  documentId: "doc-1",
                  source: "docs/rag.md",
                  title: "RAG",
                },
              },
            ],
          };
        },
      },
    });
    expect(capturedSql).toContain('FROM "matrix_rag_chunks"');
    expect(capturedSql).toContain("ILIKE ANY");
    expect(capturedSql).toContain("metadata->>");
    expect(capturedSql).not.toContain("bad-key");
    const patterns = capturedValues.find(
      (value) => Array.isArray(value) && value.every((v) => typeof v === "string"),
    ) as string[] | undefined;
    expect(
      patterns?.some((pattern) =>
        pattern.replace(/\\_/g, "_").toLowerCase().includes("mlx_queue_timeout"),
      ),
    ).toBe(true);
    expect(result[0]?.chunkId).toBe("l1");
    expect(result[0]?.similarity).toBeGreaterThan(0);
  });

  test("MLX queue spaces background evals and reports workload/priority telemetry", async () => {
    const queue = new MLXSerialQueue({
      backgroundEvalsMinIntervalMs: 35,
      defaultQueueTimeoutMs: 5_000,
    });
    const startedAt: number[] = [];
    await Promise.all([
      queue.enqueue(
        "eval-1",
        async () => {
          startedAt.push(Date.now());
        },
        { priority: "background-evals" },
      ),
      queue.enqueue(
        "eval-2",
        async () => {
          startedAt.push(Date.now());
        },
        { priority: "background-evals" },
      ),
    ]);
    expect(startedAt).toHaveLength(2);
    expect(startedAt[1]! - startedAt[0]!).toBeGreaterThanOrEqual(25);
    const snapshot = queue.snapshot();
    expect(snapshot.throttledCount).toBeGreaterThanOrEqual(1);
    expect(typeof snapshot.pendingByWorkload).toBe("object");
    expect(snapshot.backgroundEvalsMinIntervalMs).toBe(35);
    expect(snapshot.lastBackgroundEvalStartedAt).not.toBeNull();
  });

  test("background eval budget can skip LLM judges for automatic network turns", async () => {
    const engine = new MatrixEvalsEngine({
      judgeModel: {} as never,
      backgroundEnabled: false,
      backgroundMaxLlmMetrics: 2,
    });
    const record = await engine.evaluateTurn({
      source: "network",
      input: "What runtime does Matrix use?",
      output: "Matrix runs on Bun.",
      persist: false,
    });
    expect(record.details.relevancy?.info.skipped).toBe(true);
    expect(String(record.details.relevancy?.reason)).toContain("background evaluations disabled");
    expect(engine.getResourceStats().skippedBackgroundMetrics).toBeGreaterThan(0);
  });
});
