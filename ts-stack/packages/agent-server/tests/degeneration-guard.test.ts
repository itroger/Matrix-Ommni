import { describe, expect, test } from "bun:test";
import {
  ModelDegenerationError,
  RepetitionGuard,
} from "../src/streaming/degeneration-guard.ts";

describe("RepetitionGuard", () => {
  test("trips on a word-level repetition loop streamed as small deltas", () => {
    const guard = new RepetitionGuard();
    let verdict = guard.observe("好的，我来处理。");
    expect(verdict.tripped).toBe(false);

    for (let i = 0; i < 200; i++) {
      verdict = guard.observe(" ownces");
      if (verdict.tripped) break;
    }
    expect(verdict.tripped).toBe(true);
    // Clean prefix is everything before the loop garbage started.
    expect(verdict.cleanLength).toBe("好的，我来处理。".length);
    expect(verdict.preview).toContain("ownces");
    // Latched: further observe calls are no-ops.
    const again = guard.observe(" ownces");
    expect(again.tripped).toBe(false);
  });

  test("trips on a single-token loop (ownces from scratch)", () => {
    const guard = new RepetitionGuard();
    let verdict = { tripped: false, cleanLength: 0, preview: "" };
    for (let i = 0; i < 100 && !verdict.tripped; i++) {
      verdict = guard.observe("ownces ");
    }
    expect(verdict.tripped).toBe(true);
    expect(verdict.cleanLength).toBeLessThanOrEqual("ownces ".length);
  });

  test("trips on CJK single-character loops", () => {
    const guard = new RepetitionGuard();
    let verdict = { tripped: false, cleanLength: 0, preview: "" };
    for (let i = 0; i < 64 && !verdict.tripped; i++) {
      verdict = guard.observe("的");
    }
    expect(verdict.tripped).toBe(true);
  });

  test("trips on hallucinated role-marker loops", () => {
    const guard = new RepetitionGuard();
    let verdict = { tripped: false, cleanLength: 0, preview: "" };
    for (let i = 0; i < 64 && !verdict.tripped; i++) {
      verdict = guard.observe("<channel|>");
    }
    expect(verdict.tripped).toBe(true);
  });

  test("does not trip on normal prose, code, or markdown", () => {
    const guard = new RepetitionGuard();
    const samples = [
      "这是第一段内容，讲解一些概念和背景。",
      "----|----|----|----|----|----|----|----|----|----",
      "========================================",
      "    indent(    indent(    indent(    indent(",
      "ownces 出现一两次 ownces 也没关系 ownces 不算退化 ownces 对吧 ownces",
      "嗯嗯嗯嗯嗯嗯嗯嗯嗯",
    ];
    for (const sample of samples) {
      const verdict = guard.observe(sample);
      expect(verdict.tripped).toBe(false);
    }
  });

  test("handles deltas that split mid-token", () => {
    const guard = new RepetitionGuard();
    let verdict = { tripped: false, cleanLength: 0, preview: "" };
    // Stream "abc abc abc ..." two characters at a time.
    const text = "xyz ".concat("abc ".repeat(40));
    for (let i = 0; i < text.length && !verdict.tripped; i += 2) {
      verdict = guard.observe(text.slice(i, i + 2));
    }
    expect(verdict.tripped).toBe(true);
    expect(verdict.cleanLength).toBe(4);
  });
});

describe("ModelDegenerationError", () => {
  test("carries a user-facing message with the loop preview", () => {
    const err = new ModelDegenerationError("ownces");
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toContain("ownces");
    expect(err.message).toContain("重复循环");
  });
});
