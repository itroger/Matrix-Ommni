import { describe, expect, test } from "bun:test";
import { Agent } from "@mastra/core/agent";
import { TokenLimiterProcessor, ToolCallFilter } from "@mastra/core/processors";
import { InMemoryStore } from "@mastra/core/storage";
import {
  type CreateIndexParams,
  type DeleteIndexParams,
  type DeleteVectorParams,
  type DeleteVectorsParams,
  type DescribeIndexParams,
  type IndexStats,
  MastraVector,
  type QueryResult,
  type QueryVectorParams,
  type UpdateVectorParams,
  type UpsertVectorParams,
} from "@mastra/core/vector";
import { PgVector } from "@mastra/pg";
import { EmbeddingProvider, loadCoreConfig } from "@matrix-agent/core-infra";
import {
  MATRIX_WORKING_MEMORY_TEMPLATE,
  MatrixMemoryEngine,
  MatrixPgVector,
  MatrixTokenLimiter,
  resolveMastraThreadId,
} from "../src/mastra/memory/mastra-memory.ts";

/**
 * Lightweight in-memory `MastraVector` implementation for deterministic unit
 * testing of `@mastra/memory`'s `SemanticRecall` without requiring PostgreSQL.
 */
class InMemoryTestVector extends MastraVector {
  private readonly indexes = new Map<
    string,
    {
      dimension: number;
      metric: "cosine" | "euclidean" | "dotproduct";
      rows: Map<string, { vector: number[]; metadata: Record<string, unknown> }>;
    }
  >();

  constructor() {
    super({ id: "test-in-memory-vector" });
  }

  async createIndex(params: CreateIndexParams): Promise<void> {
    if (!this.indexes.has(params.indexName)) {
      this.indexes.set(params.indexName, {
        dimension: params.dimension,
        metric: params.metric ?? "cosine",
        rows: new Map(),
      });
    }
  }

  async listIndexes(): Promise<string[]> {
    return Array.from(this.indexes.keys());
  }

  async describeIndex(params: DescribeIndexParams): Promise<IndexStats> {
    const idx = this.indexes.get(params.indexName);
    return {
      dimension: idx?.dimension ?? 0,
      count: idx?.rows.size ?? 0,
      metric: idx?.metric ?? "cosine",
    };
  }

  async deleteIndex(params: DeleteIndexParams): Promise<void> {
    this.indexes.delete(params.indexName);
  }

  async upsert(params: UpsertVectorParams): Promise<string[]> {
    const idx = this.indexes.get(params.indexName);
    if (!idx) throw new Error(`Index not found: ${params.indexName}`);
    const ids: string[] = [];
    for (let i = 0; i < params.vectors.length; i++) {
      const id = params.ids?.[i] ?? crypto.randomUUID();
      idx.rows.set(id, {
        vector: params.vectors[i]!,
        metadata: (params.metadata?.[i] as Record<string, unknown>) ?? {},
      });
      ids.push(id);
    }
    return ids;
  }

  async query(params: QueryVectorParams): Promise<QueryResult[]> {
    const idx = this.indexes.get(params.indexName);
    if (!idx || !params.queryVector) return [];
    const filter = params.filter as Record<string, unknown> | undefined;
    const scored: QueryResult[] = [];
    for (const [id, row] of idx.rows.entries()) {
      if (filter && !matchesSimpleFilter(row.metadata, filter)) continue;
      const score = cosineSimilarity(params.queryVector, row.vector);
      scored.push({
        id,
        score,
        metadata: row.metadata,
        ...(params.includeVector ? { vector: row.vector } : {}),
      });
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, params.topK ?? 10);
  }

  async updateVector(params: UpdateVectorParams): Promise<void> {
    const idx = this.indexes.get(params.indexName);
    if (!idx || !params.id) return;
    const existing = idx.rows.get(params.id);
    if (!existing) return;
    idx.rows.set(params.id, {
      vector: params.update.vector ?? existing.vector,
      metadata: { ...existing.metadata, ...(params.update.metadata ?? {}) },
    });
  }

  async deleteVector(params: DeleteVectorParams): Promise<void> {
    this.indexes.get(params.indexName)?.rows.delete(params.id);
  }

  async deleteVectors(params: DeleteVectorsParams): Promise<void> {
    const idx = this.indexes.get(params.indexName);
    if (!idx) return;
    if (params.ids) {
      for (const id of params.ids) idx.rows.delete(id);
    }
    if (params.filter) {
      const filter = params.filter as Record<string, unknown>;
      for (const [id, row] of idx.rows.entries()) {
        if (matchesSimpleFilter(row.metadata, filter)) {
          idx.rows.delete(id);
        }
      }
    }
  }
}

function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    dot += av * bv;
    normA += av * av;
    normB += bv * bv;
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

function matchesSimpleFilter(
  metadata: Record<string, unknown>,
  filter: Record<string, unknown>,
): boolean {
  for (const [key, expected] of Object.entries(filter)) {
    if (key === "$and" && Array.isArray(expected)) {
      if (!expected.every((sub) => matchesSimpleFilter(metadata, sub as Record<string, unknown>))) {
        return false;
      }
      continue;
    }
    if (key === "$or" && Array.isArray(expected)) {
      if (!expected.some((sub) => matchesSimpleFilter(metadata, sub as Record<string, unknown>))) {
        return false;
      }
      continue;
    }
    const actual = metadata[key];
    if (expected && typeof expected === "object" && !Array.isArray(expected)) {
      const ops = expected as Record<string, unknown>;
      if ("$eq" in ops && actual !== ops.$eq) return false;
      if ("$ne" in ops && actual === ops.$ne) return false;
      if ("$in" in ops && Array.isArray(ops.$in) && !ops.$in.includes(actual)) return false;
      continue;
    }
    if (actual !== expected) return false;
  }
  return true;
}

/**
 * Deterministic AI SDK V2 mock LanguageModel that records every prompt it
 * receives (including system messages injected by `@mastra/memory`) and returns
 * a predictable reply.
 */
function createMockLanguageModel(replyFactory: (prompt: unknown[]) => string) {
  const seenPrompts: unknown[][] = [];
  const model = {
    specificationVersion: "v2" as const,
    provider: "mock-provider",
    modelId: "mock-chat-model",
    supportedUrls: {},
    async doGenerate(options: { prompt: unknown[] }) {
      seenPrompts.push(options.prompt);
      const text = replyFactory(options.prompt);
      return {
        content: [{ type: "text" as const, text }],
        finishReason: "stop" as const,
        usage: { inputTokens: 42, outputTokens: 18, totalTokens: 60 },
        warnings: [],
      };
    },
    async doStream(options: { prompt: unknown[] }) {
      seenPrompts.push(options.prompt);
      const text = replyFactory(options.prompt);
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue({ type: "text-start", id: "t1" });
          controller.enqueue({ type: "text-delta", id: "t1", delta: text });
          controller.enqueue({ type: "text-end", id: "t1" });
          controller.enqueue({
            type: "finish",
            finishReason: "stop",
            usage: { inputTokens: 42, outputTokens: 18, totalTokens: 60 },
          });
          controller.close();
        },
      });
      return { stream };
    },
  };
  return { model: model as any, seenPrompts };
}

function createTestEngine() {
  const config = loadCoreConfig({
    EMBEDDING_BASE_URL: undefined,
    EMBEDDING_API_KEY: undefined,
    MEMORY_RESOURCE_ID: "test-user-roger",
    MEMORY_LAST_MESSAGES: "12",
    MEMORY_MAX_HISTORY_TOKENS: "8000",
    MEMORY_SUMMARIZE_THRESHOLD_TOKENS: "4000",
    MEMORY_FILTER_TOOL_STEPS: "1",
  });
  const embedder = new EmbeddingProvider({
    EMBEDDING_BASE_URL: "",
    EMBEDDING_API_KEY: "",
  });
  const storage = new InMemoryStore({ id: "test-memory-store" });
  const vector = new InMemoryTestVector();
  const engine = new MatrixMemoryEngine({
    config,
    embedder,
    storage,
    vector,
  });
  return { engine, config, embedder, storage, vector };
}

describe("MatrixMemoryEngine (@mastra/memory + @mastra/pg + Processors)", () => {
  test("provides structured Working Memory template and persists updates across threads", async () => {
    const { engine } = createTestEngine();

    const template = await engine.memory.getWorkingMemoryTemplate({});
    expect(template).not.toBeNull();
    expect(template?.content).toBe(MATRIX_WORKING_MEMORY_TEMPLATE.trim());
    expect(template?.content).toContain("# User Profile");
    expect(template?.content).toContain("## Tech Stack & Workspace");

    const profile = `# User Profile\n\n## Identity\n- **Name**: Roger\n- **Preferred Language**: Chinese\n\n## Tech Stack & Workspace\n- **Primary Languages & Frameworks**: TypeScript, Swift 6, Next.js`;
    await engine.memory.saveThread({
      thread: {
        id: "thread-a",
        resourceId: engine.resourceId,
        title: "Profile Anchor",
        createdAt: new Date(),
        updatedAt: new Date(),
        metadata: {},
      },
    });
    await engine.memory.updateWorkingMemory({
      threadId: "thread-a",
      resourceId: engine.resourceId,
      workingMemory: profile,
    });

    // Resource-scoped: reading from a completely different thread returns the same profile
    const loadedFromThreadB = await engine.memory.getWorkingMemory({
      threadId: "thread-b",
      resourceId: engine.resourceId,
    });
    expect(loadedFromThreadB).toContain("Roger");
    expect(loadedFromThreadB).toContain("Swift 6");
  });

  test("automatically manages threads, injects Working Memory into Agent system prompt, and loads multi-turn history", async () => {
    const { engine } = createTestEngine();
    await engine.memory.saveThread({
      thread: {
        id: "thread-bootstrap",
        resourceId: engine.resourceId,
        title: "Profile Anchor",
        createdAt: new Date(),
        updatedAt: new Date(),
        metadata: {},
      },
    });
    await engine.memory.updateWorkingMemory({
      threadId: "thread-bootstrap",
      resourceId: engine.resourceId,
      workingMemory: "# User Profile\n- **Name**: Roger\n- **Role**: Principal Engineer",
    });

    const { model, seenPrompts } = createMockLanguageModel(
      () => "Hello Roger, I remember your context!",
    );

    const agent = new Agent({
      id: "test-chat-agent",
      name: "test-chat-agent",
      instructions: "You are Matrix Agent.",
      model,
      memory: engine.memory,
      inputProcessors: engine.buildInputProcessors({ isLocal: true, enableSummarizer: false }),
    });

    const callOptions = engine.getMemoryCallOptions({
      id: "session-auto-1",
      title: "Architecture Chat",
      mode: "chat",
      workspacePath: "/tmp/matrix",
    });

    // Turn 1: send ONLY the current user prompt; @mastra/memory auto-creates thread & injects Working Memory
    const res1 = await agent.generate("Let's design the new memory pipeline.", {
      memory: callOptions,
    });
    expect(res1.text).toContain("Hello Roger");

    // Verify Working Memory was automatically injected by @mastra/memory's WorkingMemory processor
    const firstPromptJson = JSON.stringify(seenPrompts[0]);
    expect(firstPromptJson).toContain("Principal Engineer");

    // Turn 2: send ONLY the follow-up message; @mastra/memory automatically loads Turn 1 history
    await agent.generate("What did we just talk about?", {
      memory: callOptions,
    });
    const secondPromptJson = JSON.stringify(seenPrompts[1]);
    expect(secondPromptJson).toContain("Let's design the new memory pipeline.");
    expect(secondPromptJson).toContain("Hello Roger, I remember your context!");

    // Thread lifecycle: native @mastra/memory CRUD plus Matrix title sync
    const listed = await engine.memory.listThreads({
      filter: { resourceId: engine.resourceId },
      page: 0,
      perPage: 50,
    });
    expect(listed.threads.some((t) => t.id === "session-auto-1")).toBe(true);

    await engine.syncThreadTitle("session-auto-1", "Renamed Memory Thread");
    const renamed = await engine.memory.getThreadById({
      threadId: "session-auto-1",
      resourceId: engine.resourceId,
    });
    expect(renamed?.title).toBe("Renamed Memory Thread");

    await engine.memory.deleteThread("session-auto-1");
    await engine.memory.settled();
    const afterDelete = await engine.memory.getThreadById({
      threadId: "session-auto-1",
      resourceId: engine.resourceId,
    });
    expect(afterDelete).toBeNull();
  });

  test("indexes and retrieves cross-thread memories via @mastra/memory SemanticRecall", async () => {
    const { engine } = createTestEngine();

    await engine.saveContextNote({
      sessionId: "session-alpha",
      kind: "decision",
      sourceMode: "chat",
      content:
        "We decided to use PostgreSQL halfvec HNSW index for 2304-dim EmbeddingGemma vectors.",
    });
    await engine.saveContextNote({
      sessionId: "session-beta",
      kind: "fact",
      sourceMode: "code",
      content: "The iOS client uses APNs token-based authentication for approval notifications.",
    });

    const hits = await engine.recallSemantic("PostgreSQL halfvec 2304 EmbeddingGemma", {
      threadId: "session-gamma",
      topK: 3,
      threshold: 0.01,
    });

    expect(hits.length).toBeGreaterThan(0);
    expect(hits.some((h) => h.content.includes("halfvec"))).toBe(true);
  });

  test("deleteContextNotes removes native messages and semantic-recall vectors while preserving user notes", async () => {
    const { engine } = createTestEngine();
    const bridgeId = crypto.randomUUID();
    await engine.saveContextNote({
      id: bridgeId,
      sessionId: "session-rewind",
      kind: "code_context",
      sourceMode: "code",
      content: "Removed OpenCode bridge context about obsolete pgvector migration.",
      metadata: {
        matrixBridge: "opencode",
        sourceMessageId: "source-removed",
      },
    });
    await engine.saveContextNote({
      id: "user-saved-fact",
      sessionId: "session-rewind",
      kind: "fact",
      sourceMode: "chat",
      content: "User-saved long-term fact about PostgreSQL halfvec embeddings.",
    });

    const before = await engine.recallSemantic("obsolete pgvector migration", {
      threadId: "session-rewind",
      topK: 5,
      threshold: 0.01,
    });
    expect(before.some((hit) => hit.id === bridgeId)).toBe(true);

    expect(await engine.deleteContextNotes([bridgeId])).toBe(1);
    await engine.memory.settled();

    const afterRemoved = await engine.recallSemantic("obsolete pgvector migration", {
      threadId: "session-rewind",
      topK: 5,
      threshold: 0.01,
    });
    expect(afterRemoved.some((hit) => hit.id === bridgeId)).toBe(false);

    const preserved = await engine.recallSemantic("PostgreSQL halfvec embeddings", {
      threadId: "session-rewind",
      topK: 5,
      threshold: 0.01,
    });
    expect(preserved.some((hit) => hit.id === "user-saved-fact")).toBe(true);
    const rows = await engine.listThreadMessages("session-rewind");
    expect(rows.some((row) => row.id === bridgeId)).toBe(false);
    expect(rows.some((row) => row.id === "user-saved-fact")).toBe(true);
  });

  test("buildInputProcessors wires ToolCallFilter and TokenLimiterProcessor correctly", async () => {
    const { engine } = createTestEngine();
    const processors = engine.buildInputProcessors({
      isLocal: true,
      tokenLimit: 4096,
      filterAfterToolSteps: 1,
    });

    expect(processors.some((p) => p instanceof ToolCallFilter)).toBe(true);
    expect(processors.some((p) => p instanceof TokenLimiterProcessor)).toBe(true);

    // Exercise ToolCallFilter directly on a multi-step prompt with older tool calls
    const filter = processors.find((p): p is ToolCallFilter => p instanceof ToolCallFilter)!;
    const prompt: any[] = [
      { role: "system", content: "You are Matrix Agent." },
      { role: "user", content: [{ type: "text", text: "Generate an image" }] },
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "old-call-1",
            toolName: "image.generate",
            input: { prompt: "sunset" },
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "old-call-1",
            toolName: "image.generate",
            output: { type: "text", value: "large-image-payload" },
          },
        ],
      },
      { role: "assistant", content: [{ type: "text", text: "Generated!" }] },
      { role: "user", content: [{ type: "text", text: "Now check git status" }] },
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "recent-call-2",
            toolName: "git.status",
            input: {},
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "recent-call-2",
            toolName: "git.status",
            output: { type: "text", value: "clean" },
          },
        ],
      },
    ];

    const filtered = await filter.processLLMRequest({
      prompt,
      model: {} as any,
      stepNumber: 1,
      state: {},
      steps: [],
      abort: (() => {
        throw new Error("aborted");
      }) as any,
      retryCount: 0,
    });
    expect(filtered).toBeDefined();
    const serialized = JSON.stringify(filtered!.prompt);
    expect(serialized).not.toContain("old-call-1");
    expect(serialized).toContain("recent-call-2");
  });

  test("token limiter trims history with a denied tool result and forwards the denial intact", async () => {
    const { engine } = createTestEngine();
    const limiter = engine
      .buildInputProcessors({ isLocal: true, tokenLimit: 512 })
      .find((processor) => processor instanceof TokenLimiterProcessor)!;
    const denied = {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "denied-call",
          toolName: "image.generate",
          output: { type: "execution-denied", reason: "User declined" },
        },
      ],
    };
    const call = {
      role: "assistant",
      content: [
        {
          type: "tool-call",
          toolCallId: "denied-call",
          toolName: "image.generate",
          input: {},
        },
      ],
    };
    const user = { role: "user", content: [{ type: "text", text: "Generate an image" }] };
    const result = await limiter.processLLMRequest({
      prompt: [
        { role: "user", content: [{ type: "text", text: "old message ".repeat(1000) }] },
        user,
        call,
        denied,
      ],
    } as Parameters<typeof limiter.processLLMRequest>[0]);

    expect(result?.prompt).toEqual([user, call, denied]);
    expect(result?.prompt?.[2]).toBe(denied);
  });

  test("token limiter forwards legacy MCP results in a provider-compatible envelope", async () => {
    const { engine } = createTestEngine();
    const limiter = engine
      .buildInputProcessors({ isLocal: true })
      .find((processor) => processor instanceof TokenLimiterProcessor)!;
    const output = { type: "content", content: [{ type: "text", text: "file listed" }] };
    const part = { type: "tool-result", toolCallId: "legacy", toolName: "list", output };
    const result = await limiter.processLLMRequest({
      prompt: [{ role: "tool", content: [part] }],
    } as Parameters<typeof limiter.processLLMRequest>[0]);

    expect(result?.prompt).toEqual([
      {
        role: "tool",
        content: [{ ...part, output: { type: "json", value: output } }],
      },
    ]);
    expect(part.output).toBe(output);
  });

  test("summarizeThread summarizes stored thread history via Memory.summarizeThread()", async () => {
    const { engine } = createTestEngine();
    await engine.saveContextNote({
      sessionId: "thread-to-summarize",
      content: "We reviewed the Mastra Memory migration plan and approved halfvec support.",
    });

    const { model } = createMockLanguageModel(
      () =>
        "<observations>\n- Approved Mastra Memory migration with halfvec support.\n</observations>",
    );

    const result = await engine.summarizeThread("thread-to-summarize", { model });
    expect(result.summary).toContain("Approved Mastra Memory migration");
  });

  test("MatrixPgVector automatically selects halfvec when dimension > 2000", async () => {
    const captured: Array<Record<string, unknown>> = [];
    const originalCreateIndex = PgVector.prototype.createIndex;
    PgVector.prototype.createIndex = async (params: any) => {
      captured.push(params);
    };

    try {
      const vec = new MatrixPgVector({
        id: "test-pg-vec",
        connectionString: "postgres://postgres:postgres@127.0.0.1:5432/omni_agent",
      });
      await vec.createIndex({ indexName: "idx_2000", dimension: 2000 });
      await vec.createIndex({ indexName: "idx_2001", dimension: 2001 });
      await vec.createIndex({ indexName: "idx_2304", dimension: 2304 });
      await vec.createIndex({ indexName: "idx_1536", dimension: 1536 });
      await vec.createIndex({ indexName: "idx_4000", dimension: 4000 });
      await vec.createIndex({ indexName: "idx_unindexed", dimension: 4096, buildIndex: false });
      await vec.createIndex({ indexName: "idx_bit", dimension: 4096, vectorType: "bit" });
      await vec.disconnect().catch(() => {});
    } finally {
      PgVector.prototype.createIndex = originalCreateIndex;
    }

    expect(captured[0]?.vectorType).toBe("vector");
    expect(captured[1]?.vectorType).toBe("halfvec");
    expect(captured[2]?.vectorType).toBe("halfvec");
    expect(captured[3]?.vectorType).toBe("vector");
    expect(captured[4]?.vectorType).toBe("halfvec");
    expect(captured[5]).toMatchObject({ vectorType: "halfvec", buildIndex: false });
    expect(captured[6]?.vectorType).toBe("bit");
  });

  test("EmbeddingProvider exposes the native AI SDK V4 embedding model contract", async () => {
    const embedder = new EmbeddingProvider({ EMBEDDING_BASE_URL: "", EMBEDDING_API_KEY: "" });
    const model = embedder.asEmbeddingModel();
    expect(model.specificationVersion).toBe("v4");
    const res = await model.doEmbed({ values: ["hello mastra memory", "pgvector recall"] });
    expect(res.embeddings.length).toBe(2);
    expect(res.embeddings[0]?.length).toBe(2304);
  });

  test("summarizes threads and exposes engine status (memory HTTP routes served natively by @mastra/hono)", async () => {
    const { engine } = createTestEngine();
    const { model } = createMockLanguageModel(
      () => "<observations>\n- Summarized thread via engine.\n</observations>",
    );
    const engineWithRouter = new MatrixMemoryEngine({
      config: loadCoreConfig({
        EMBEDDING_BASE_URL: undefined,
        EMBEDDING_API_KEY: undefined,
        MEMORY_RESOURCE_ID: "rest-user",
      }),
      embedder: new EmbeddingProvider({ EMBEDDING_BASE_URL: "", EMBEDDING_API_KEY: "" }),
      storage: new InMemoryStore({ id: "rest-store" }),
      vector: new InMemoryTestVector(),
      modelRouter: {
        resolve: () => ({ model, modelId: "mock", provider: "mock", isLocal: true }),
      } as any,
    });

    const statusJson = engineWithRouter.getStatus();
    expect(statusJson.engine).toBe("@mastra/memory");
    expect(statusJson.workingMemory.enabled).toBe(true);
    expect(statusJson.processors.toolCallFilter.preserveModelOutput).toBe(true);

    // Seed a thread with stored history, then summarize it
    await engineWithRouter.saveContextNote({
      sessionId: "rest-thread-1",
      content: "Alice prefers Bun and TypeScript for backend services.",
    });

    const summary = await engineWithRouter.summarizeThread("rest-thread-1", {});
    expect(summary.summary).toContain("Summarized thread via engine");

    // Keep unused engine variable referenced cleanly
    expect(engine.getStatus().engine).toBe("@mastra/memory");
  });

  test("keeps Mastra thread conversation aligned with persisted UI turns across truncation and context notes", async () => {
    const { engine } = createTestEngine();
    const replies = ["First answer", "Second answer"];
    let replyIndex = 0;
    const { model } = createMockLanguageModel(() => replies[replyIndex++] ?? "fallback");

    const agent = new Agent({
      id: "consistency-agent",
      name: "consistency-agent",
      instructions: "You are Matrix Agent.",
      model,
      memory: engine.memory,
    });

    const session = {
      id: "sess-ui-consistency",
      title: "UI consistency",
      mode: "chat" as const,
      workspacePath: null,
      mastraThreadId: "mastra-thread-custom",
    };
    const callOptions = engine.getMemoryCallOptions(session);
    expect(callOptions.thread.id).toBe("mastra-thread-custom");
    expect(engine.getMemoryCallOptions({ ...session, mastraThreadId: null }).thread.id).toBe(
      session.id,
    );

    // Simulate Matrix product persistence: one user row + one assistant row per turn.
    const uiRows: Array<{ role: "user" | "assistant"; content: string }> = [];
    for (const prompt of ["First question", "Second question"]) {
      uiRows.push({ role: "user", content: prompt });
      const result = await agent.generate(prompt, { memory: callOptions });
      uiRows.push({ role: "assistant", content: result.text });
    }

    const before = await engine.listThreadMessages("mastra-thread-custom");
    expect(before.filter((m) => !m.contextNote).map((m) => [m.role, m.content])).toEqual([
      ["user", "First question"],
      ["assistant", "First answer"],
      ["user", "Second question"],
      ["assistant", "Second answer"],
    ]);
    expect(before.filter((m) => !m.contextNote).map((m) => m.content)).toEqual(
      uiRows.map((row) => row.content),
    );

    // Context notes live in the same thread for semantic recall but are not UI rows.
    await engine.saveContextNote({
      threadId: "mastra-thread-custom",
      content: "Remember: UI history and Mastra conversation turns must stay aligned.",
      kind: "decision",
    });

    // Withdraw the second UI turn (2 messages): Mastra deletes the matching
    // conversation turn while preserving the memory annotation.
    const deleted = await engine.truncateThreadMessages("mastra-thread-custom", 2);
    expect(deleted).toBe(2);
    const after = await engine.listThreadMessages("mastra-thread-custom");
    expect(after.filter((m) => !m.contextNote).map((m) => [m.role, m.content])).toEqual([
      ["user", "First question"],
      ["assistant", "First answer"],
    ]);
    expect(after.filter((m) => m.contextNote)).toHaveLength(1);
    expect(after.find((m) => m.contextNote)?.content).toContain("UI history");
  });

  test("truncateThreadMessages propagates storage errors instead of treating them as an empty thread", async () => {
    const { engine } = createTestEngine();
    const memory = engine.memory as any;
    const originalGetThreadById = memory.getThreadById;
    const originalDeleteMessages = memory.deleteMessages;
    let deleteCalls = 0;

    try {
      memory.getThreadById = async () => {
        throw new Error("memory storage unavailable");
      };
      await expect(engine.truncateThreadMessages("thread-error", 0)).rejects.toThrow(
        "memory storage unavailable",
      );

      memory.getThreadById = originalGetThreadById;
      memory.deleteMessages = async () => {
        deleteCalls += 1;
        throw new Error("delete failed");
      };
      await engine.saveContextNote({ sessionId: "thread-delete-error", content: "note" });
      // Seed a thread that has a stored message before forcing delete failure.
      await engine.memory.saveMessages({
        messages: [
          {
            id: crypto.randomUUID(),
            role: "user",
            createdAt: new Date(),
            threadId: "thread-delete-error",
            resourceId: engine.resourceId,
            content: { format: 2, parts: [{ type: "text", text: "hello" }], content: "hello" },
          },
        ],
      });
      await expect(engine.truncateThreadMessages("thread-delete-error", 0)).rejects.toThrow(
        "delete failed",
      );
      expect(deleteCalls).toBe(1);
    } finally {
      memory.getThreadById = originalGetThreadById;
      memory.deleteMessages = originalDeleteMessages;
    }
  });

  test("MatrixPgVector honors explicit vectorType while defaulting >2000 dims to halfvec", async () => {
    const captured: Array<{ indexName: string; dimension: number; vectorType?: string }> = [];
    const originalCreateIndex = PgVector.prototype.createIndex;
    PgVector.prototype.createIndex = async (params: any) => {
      captured.push(params);
    };
    try {
      const vec = new MatrixPgVector({
        id: "test-pg-vec-explicit",
        connectionString: "postgresql://localhost:5432/matrix_test",
      });
      await vec.createIndex({
        indexName: "idx_explicit_halfvec",
        dimension: 1536,
        vectorType: "halfvec",
      });
      await vec.createIndex({
        indexName: "idx_explicit_vector",
        dimension: 2304,
        vectorType: "vector",
      });
      await vec.createIndex({ indexName: "idx_auto_halfvec", dimension: 2304 });
      await vec.disconnect().catch(() => {});
    } finally {
      PgVector.prototype.createIndex = originalCreateIndex;
    }

    expect(captured[0]?.vectorType).toBe("halfvec");
    expect(captured[1]?.vectorType).toBe("vector");
    expect(captured[2]?.vectorType).toBe("halfvec");
  });

  test("MatrixTokenLimiter handles V2/V3 tool-results, execution-denied, legacy MCP outputs, and contiguous truncation", async () => {
    const limiter = new MatrixTokenLimiter({ limit: 400, trimMode: "contiguous" });

    // 1. V3 execution-denied + V2 text/json + legacy unwrapped MCP tool result
    const deniedOutput = { type: "execution-denied", reason: "User rejected shell command" };
    const prompt: any[] = [
      { role: "system", content: "You are Matrix." },
      {
        role: "user",
        content: [{ type: "text", text: "Run a check and read legacy history." }],
      },
      {
        role: "assistant",
        content: [
          { type: "tool-call", toolCallId: "tc-legacy", toolName: "apple_notes_list", input: {} },
          { type: "tool-call", toolCallId: "tc-v2", toolName: "git_status", input: {} },
          {
            type: "tool-call",
            toolCallId: "tc-denied",
            toolName: "shell_exec",
            input: { cmd: "rm -rf /tmp/x" },
          },
        ],
      },
      {
        role: "tool",
        content: [
          // Legacy unwrapped MCP output (raw object without { type, value } envelope)
          {
            type: "tool-result",
            toolCallId: "tc-legacy",
            toolName: "apple_notes_list",
            output: { notes: ["A", "B"] },
          },
          // Standard V2 json output
          {
            type: "tool-result",
            toolCallId: "tc-v2",
            toolName: "git_status",
            output: { type: "json", value: { clean: true } },
          },
          // V3 execution-denied output (would throw in native @mastra/core@1.89.0 TokenLimiterProcessor)
          {
            type: "tool-result",
            toolCallId: "tc-denied",
            toolName: "shell_exec",
            output: deniedOutput,
          },
        ],
      },
      {
        role: "user",
        content: [{ type: "text", text: "Thanks!" }],
      },
    ];

    const res = await limiter.processLLMRequest({ prompt } as any);
    expect(res?.prompt).toBeDefined();
    const toolMsg = res!.prompt.find((m: any) => m.role === "tool") as any;
    expect(toolMsg).toBeDefined();
    // Legacy unwrapped output normalized to { type: "json", value }
    expect(toolMsg.content[0].output).toEqual({ type: "json", value: { notes: ["A", "B"] } });
    // Standard V2 output untouched
    expect(toolMsg.content[1].output).toEqual({ type: "json", value: { clean: true } });
    // Native counting preserves the original denial
    expect(toolMsg.content[2].output).toBe(deniedOutput);

    // 2. Contiguous truncation drops oldest turns while keeping recent turns within budget
    const tightLimiter = new MatrixTokenLimiter({ limit: 90, trimMode: "contiguous" });
    const longPrompt: any[] = [
      { role: "system", content: "Sys." },
      { role: "user", content: [{ type: "text", text: "Old message ".repeat(80) }] },
      { role: "assistant", content: [{ type: "text", text: "Old reply ".repeat(80) }] },
      { role: "user", content: [{ type: "text", text: "Latest short question" }] },
    ];
    const trimmed = await tightLimiter.processLLMRequest({ prompt: longPrompt } as any);
    expect(trimmed?.prompt).toBeDefined();
    expect(trimmed!.prompt.length).toBeLessThan(longPrompt.length);
    const lastMsg = trimmed!.prompt[trimmed!.prompt.length - 1] as any;
    expect(lastMsg.content[0].text).toBe("Latest short question");
  });

  test("MatrixTokenLimiter preserves native tool outputs and normalizes raw historical outputs", async () => {
    const limiter = new MatrixTokenLimiter({ limit: 4000, trimMode: "contiguous" });
    const nativeOutputs = [
      { type: "text", value: "plain" },
      { type: "json", value: { ok: true } },
      { type: "error-text", value: "failed" },
      { type: "error-json", value: { code: 1 } },
      { type: "content", value: [{ type: "text", text: "nested" }] },
      { type: "execution-denied", reason: "denied" },
    ];
    const rawOutputs: unknown[] = [
      "raw string",
      { raw: true },
      null,
      { type: "content", content: [{ type: "text", text: "old mcp" }] },
    ];
    const content = [...nativeOutputs, ...rawOutputs].map((output, index) => ({
      type: "tool-result",
      toolCallId: `tc-${index}`,
      toolName: "tool",
      output,
    }));
    const result = await limiter.processLLMRequest({
      prompt: [{ role: "tool", content }],
    } as any);
    const outputs = (result!.prompt[0] as any).content.map((part: any) => part.output);

    expect(outputs.slice(0, nativeOutputs.length)).toEqual(nativeOutputs);
    expect(outputs[nativeOutputs.length]).toEqual({ type: "text", value: "raw string" });
    expect(outputs[nativeOutputs.length + 1]).toEqual({ type: "json", value: { raw: true } });
    expect(outputs[nativeOutputs.length + 2]).toEqual({ type: "json", value: null });
    expect(outputs[nativeOutputs.length + 3]).toEqual({
      type: "json",
      value: { type: "content", content: [{ type: "text", text: "old mcp" }] },
    });
  });

  test("resolves one shared Mastra thread for both Chat and Code and deletes it cleanly", async () => {
    const { engine } = createTestEngine();
    const session = {
      id: "session-shared-thread",
      title: "Shared Thread",
      mode: "code" as const,
      workspacePath: "/tmp/project",
      mastraThreadId: "mastra-shared-thread",
    };
    expect(resolveMastraThreadId(session)).toBe("mastra-shared-thread");
    expect(resolveMastraThreadId({ ...session, mastraThreadId: null })).toBe(session.id);

    const chatOptions = engine.getMemoryCallOptions({ ...session, mode: "chat" });
    const codeOptions = engine.getMemoryCallOptions({ ...session, mode: "code" });
    expect(chatOptions.thread.id).toBe("mastra-shared-thread");
    expect(codeOptions.thread.id).toBe(chatOptions.thread.id);
    expect(chatOptions.resource).toBe(codeOptions.resource);

    await engine.saveContextNote({
      threadId: chatOptions.thread.id,
      content: "Shared thread note",
    });
    expect(await engine.listThreadMessages(chatOptions.thread.id)).toHaveLength(1);

    await engine.deleteThread(chatOptions.thread.id);
    expect(await engine.listThreadMessages(chatOptions.thread.id)).toHaveLength(0);
    await expect(engine.deleteThread("missing-thread")).resolves.toBeUndefined();
  });

  test("keeps native Observational Memory configuration active when enabled", () => {
    const config = loadCoreConfig({
      EMBEDDING_BASE_URL: undefined,
      EMBEDDING_API_KEY: undefined,
      MEMORY_OBSERVATIONAL_ENABLED: "true",
      MEMORY_OBSERVATIONAL_SCOPE: "thread",
      MEMORY_OBSERVATIONAL_MESSAGE_TOKENS: "12000",
      MEMORY_OBSERVATIONAL_OBSERVATION_TOKENS: "60000",
      MEMORY_OBSERVATIONAL_ASYNC_BUFFERING: "false",
    });
    const { model } = createMockLanguageModel(() => "unused");
    const engine = new MatrixMemoryEngine({
      config,
      embedder: new EmbeddingProvider({ EMBEDDING_BASE_URL: "", EMBEDDING_API_KEY: "" }),
      storage: new InMemoryStore({ id: "test-om-store" }),
      vector: new InMemoryTestVector(),
      modelRouter: {
        resolve: () => ({ model, modelId: "mock", provider: "mock", isLocal: true }),
      } as any,
    });
    const status = engine.getStatus();
    expect(status.observationalMemory.enabled).toBe(true);
    expect(status.observationalMemory.messageTokens).toBe(12000);
    expect(status.observationalMemory.observationTokens).toBe(60000);
  });
});
