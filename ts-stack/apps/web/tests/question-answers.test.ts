import { describe, expect, test } from "bun:test";
import { answerAtoms, resultText } from "@matrix-agent/markdown-renderer";

describe("answerAtoms", () => {
  test("splits comma/newline separated answers and trims whitespace", () => {
    const atoms = answerAtoms("Option A, Option B\nOption C");
    expect(atoms.has("Option A")).toBe(true);
    expect(atoms.has("Option B")).toBe(true);
    expect(atoms.has("Option C")).toBe(true);
  });

  test("ignores non-string tool results", () => {
    expect(answerAtoms({ answers: { q1: "Use MLX" } }).size).toBe(0);
    expect(answerAtoms(["Yes", "No"]).size).toBe(0);
  });

  test("does not treat a substring as a selected option", () => {
    const atoms = answerAtoms("I said yes earlier but now choose No");
    expect(atoms.has("Yes")).toBe(false);
    expect(atoms.has("No")).toBe(false);
    expect(atoms.has("I said yes earlier but now choose No")).toBe(true);
  });

  test("extracts answers from OpenCode's question summary text", () => {
    const atoms = answerAtoms(
      'User has answered your questions: "这个页面主要是为了什么？"="补齐现有产品功能", ' +
        '"视觉风格走哪个方向？"="B1 延续现有双主题", ' +
        '"你想设计哪一类页面？（可多选）"="A1 观测仪表盘、A4 记忆中心". ' +
        "You can now continue with the user's answers in mind.",
    );
    expect(atoms.has("补齐现有产品功能")).toBe(true);
    expect(atoms.has("B1 延续现有双主题")).toBe(true);
    // Multi-select answers joined with a Chinese enumeration comma also match
    // each individual option label.
    expect(atoms.has("A1 观测仪表盘")).toBe(true);
    expect(atoms.has("A4 记忆中心")).toBe(true);
    // Question text embedded in the pairs must not be mistaken for an answer.
    expect(atoms.has("视觉风格走哪个方向？")).toBe(false);
  });

  test("handles empty and non-string values", () => {
    expect(answerAtoms(undefined).size).toBe(0);
    expect(answerAtoms(null).size).toBe(0);
    expect(answerAtoms("").size).toBe(0);
    expect(answerAtoms(true).size).toBe(0);
    expect(answerAtoms(42).size).toBe(0);
  });
});

describe("resultText", () => {
  test("returns strings as-is and stringifies objects", () => {
    expect(resultText("hello")).toBe("hello");
    expect(resultText({ a: 1 })).toBe('{"a":1}');
    expect(resultText(undefined)).toBe("");
    expect(resultText(null)).toBe("");
  });
});
