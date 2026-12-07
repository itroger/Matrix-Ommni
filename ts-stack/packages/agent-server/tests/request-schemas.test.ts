import { describe, expect, test } from "bun:test";
import {
  EvalsRunRequestSchema,
  NetworkRunRequestSchema,
  RagIngestRequestSchema,
  RagQueryRequestSchema,
  ResumeWorkflowRequestSchema,
  RunWorkflowRequestSchema,
  TruncateSessionRequestSchema,
  UpdateSessionRequestSchema,
  UpsertWorkingMemoryRequestSchema,
} from "@matrix-agent/shared-types";

describe("Request schema bounds (resource-exhaustion guards)", () => {
  test("RagIngestRequestSchema bounds maxFiles, chunkSize and overlap", () => {
    expect(
      RagIngestRequestSchema.safeParse({ path: "/tmp", maxFiles: 100, chunkSize: 700, overlap: 100 })
        .success,
    ).toBe(true);

    // Unbounded values that could exhaust local resources must be rejected.
    expect(RagIngestRequestSchema.safeParse({ path: "/tmp", maxFiles: 1e9 }).success).toBe(false);
    expect(RagIngestRequestSchema.safeParse({ path: "/tmp", maxFiles: 0 }).success).toBe(false);
    expect(RagIngestRequestSchema.safeParse({ path: "/tmp", chunkSize: 1 }).success).toBe(false);
    expect(RagIngestRequestSchema.safeParse({ path: "/tmp", chunkSize: 100_000 }).success).toBe(
      false,
    );
    expect(RagIngestRequestSchema.safeParse({ path: "/tmp", overlap: -1 }).success).toBe(false);

    // overlap must stay smaller than chunkSize.
    expect(
      RagIngestRequestSchema.safeParse({ path: "/tmp", chunkSize: 500, overlap: 500 }).success,
    ).toBe(false);
    expect(
      RagIngestRequestSchema.safeParse({ path: "/tmp", chunkSize: 500, overlap: 499 }).success,
    ).toBe(true);
  });

  test("RagIngestRequestSchema requires a non-blank path or content", () => {
    expect(RagIngestRequestSchema.safeParse({}).success).toBe(false);
    expect(RagIngestRequestSchema.safeParse({ path: "   " }).success).toBe(false);
    expect(RagIngestRequestSchema.safeParse({ content: "   " }).success).toBe(false);
    expect(RagIngestRequestSchema.safeParse({ content: "hello" }).success).toBe(true);
    expect(RagIngestRequestSchema.safeParse({ content: "x".repeat(2_000_001) }).success).toBe(
      false,
    );
  });

  test("RagQueryRequestSchema bounds topK and minSimilarity", () => {
    expect(RagQueryRequestSchema.safeParse({ query: "q" }).success).toBe(true);
    expect(RagQueryRequestSchema.safeParse({ query: "q", topK: 31 }).success).toBe(false);
    expect(RagQueryRequestSchema.safeParse({ query: "q", topK: 0 }).success).toBe(false);
    expect(RagQueryRequestSchema.safeParse({ query: "q", topK: 30 }).success).toBe(true);
    expect(RagQueryRequestSchema.safeParse({ query: "q", minSimilarity: 1.5 }).success).toBe(
      false,
    );
    expect(RagQueryRequestSchema.safeParse({ query: "q", minSimilarity: 0.08 }).success).toBe(
      true,
    );
    expect(RagQueryRequestSchema.safeParse({ query: "" }).success).toBe(false);
  });

  test("RunWorkflowRequestSchema rejects non-object payloads", () => {
    expect(RunWorkflowRequestSchema.safeParse({ theme: "tech" }).success).toBe(true);
    expect(RunWorkflowRequestSchema.safeParse(["not", "an", "object"]).success).toBe(false);
    expect(RunWorkflowRequestSchema.safeParse("nope").success).toBe(false);
  });

  test("ResumeWorkflowRequestSchema defaults stepId and resumeData", () => {
    const parsed = ResumeWorkflowRequestSchema.safeParse({});
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.stepId).toBe("save-to-notes");
      expect(parsed.data.resumeData).toEqual({});
    }
  });

  test("NetworkRunRequestSchema validates task and model tier", () => {
    expect(NetworkRunRequestSchema.safeParse({ task: "do it" }).success).toBe(true);
    expect(NetworkRunRequestSchema.safeParse({ task: "" }).success).toBe(false);
    expect(NetworkRunRequestSchema.safeParse({ task: "  " }).success).toBe(false);
    expect(NetworkRunRequestSchema.safeParse({ task: "do it", modelTier: "auto" }).success).toBe(
      false,
    );
    expect(
      NetworkRunRequestSchema.safeParse({ task: "do it", modelTier: "cloud-fast" }).success,
    ).toBe(true);
  });

  test("EvalsRunRequestSchema requires bounded input and output", () => {
    expect(EvalsRunRequestSchema.safeParse({ input: "q", output: "a" }).success).toBe(true);
    expect(EvalsRunRequestSchema.safeParse({ input: "q" }).success).toBe(false);
    expect(EvalsRunRequestSchema.safeParse({ input: "x".repeat(20_001), output: "a" }).success).toBe(
      false,
    );
  });

  test("UpsertWorkingMemoryRequestSchema rejects blank and oversized content", () => {
    expect(UpsertWorkingMemoryRequestSchema.safeParse({ content: "note" }).success).toBe(true);
    expect(UpsertWorkingMemoryRequestSchema.safeParse({ content: "   " }).success).toBe(false);
    expect(UpsertWorkingMemoryRequestSchema.safeParse({ content: "x".repeat(50_001) }).success).toBe(
      false,
    );
  });

  test("UpdateSessionRequestSchema trims and bounds the title", () => {
    const parsed = UpdateSessionRequestSchema.safeParse({ title: "  New title  " });
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.title).toBe("New title");
    expect(UpdateSessionRequestSchema.safeParse({ title: "" }).success).toBe(false);
    expect(UpdateSessionRequestSchema.safeParse({ title: "x".repeat(201) }).success).toBe(false);
  });

  test("TruncateSessionRequestSchema accepts exactly one bounded integer cut anchor", () => {
    expect(TruncateSessionRequestSchema.safeParse({ keepCount: 5 }).success).toBe(true);
    expect(TruncateSessionRequestSchema.safeParse({ keepCount: -1 }).success).toBe(false);
    expect(TruncateSessionRequestSchema.safeParse({ keepCount: 1.5 }).success).toBe(false);
    expect(TruncateSessionRequestSchema.safeParse({ keepCount: "3" }).success).toBe(false);
    // deleteCount removes the NEWEST rows; it is the anchor windowed clients
    // (GET /sessions/:id caps at 100 messages) must use.
    expect(TruncateSessionRequestSchema.safeParse({ deleteCount: 2 }).success).toBe(true);
    expect(TruncateSessionRequestSchema.safeParse({ deleteCount: -1 }).success).toBe(false);
    expect(TruncateSessionRequestSchema.safeParse({ deleteCount: 1.5 }).success).toBe(false);
    expect(TruncateSessionRequestSchema.safeParse({ deleteCount: "3" }).success).toBe(false);
    // Both optional at the schema level; the route rejects neither/both so
    // an ambiguous cut can never silently pick the wrong end of the history.
    expect(TruncateSessionRequestSchema.safeParse({}).success).toBe(true);
    expect(
      TruncateSessionRequestSchema.safeParse({ keepCount: 5, deleteCount: 2 }).success,
    ).toBe(true);
  });
});
