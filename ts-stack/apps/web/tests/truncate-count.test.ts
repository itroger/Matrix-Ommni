import { describe, expect, test } from "bun:test";
import { countPersistedMessageRows } from "@matrix-agent/client-sdk";
import type { TranscriptEntry } from "@matrix-agent/client-sdk";

function entry(patch: Partial<TranscriptEntry> & { id: string }): TranscriptEntry {
  return {
    role: "assistant",
    mode: "code",
    engine: "opencode",
    content: "",
    parts: [],
    diffs: [],
    streaming: false,
    createdAt: new Date().toISOString(),
    ...patch,
  };
}

describe("countPersistedMessageRows", () => {
  test("counts persisted user/assistant rows from the end of a transcript", () => {
    const entries = [
      entry({ id: "m1", role: "user" }),
      entry({ id: "m2", role: "assistant" }),
    ];
    expect(countPersistedMessageRows(entries)).toBe(2);
  });

  test("includes error assistant rounds (engines persist them with metadata.error)", () => {
    const entries = [
      entry({ id: "a1", role: "assistant", error: "boom" }),
      entry({ id: "u1", role: "user" }),
    ];
    expect(countPersistedMessageRows(entries)).toBe(2);
  });

  test("excludes locally synthesized placeholders that have no DB row", () => {
    const entries = [
      entry({ id: "err-123" }),
      entry({ id: "diff-456" }),
      entry({ id: "sys-mode-9", role: "system" }),
    ];
    expect(countPersistedMessageRows(entries)).toBe(0);
  });

  test("excludes failed optimistic sends (never accepted by the server)", () => {
    const entries = [
      entry({ id: "u1", role: "user" }),
      entry({ id: "u2", role: "user", failed: true, error: "network down" }),
    ];
    expect(countPersistedMessageRows(entries)).toBe(1);
  });

  test("excludes streaming entries (truncate-owned stop discards the partial row)", () => {
    const entries = [
      entry({ id: "u1", role: "user" }),
      entry({ id: "a2", streaming: true }),
    ];
    expect(countPersistedMessageRows(entries)).toBe(1);
  });
});
