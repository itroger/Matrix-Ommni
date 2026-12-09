import { describe, expect, test } from "bun:test";
import { parseEtimeToMs } from "../src/mlx/model-manager.ts";

describe("parseEtimeToMs", () => {
  test("parses MM:SS format", () => {
    expect(parseEtimeToMs("00:05")).toBe(5_000);
    expect(parseEtimeToMs("05:30")).toBe(330_000);
    expect(parseEtimeToMs(" 12:34 ")).toBe((12 * 60 + 34) * 1_000);
  });

  test("parses HH:MM:SS format", () => {
    expect(parseEtimeToMs("01:02:03")).toBe((3_600 + 120 + 3) * 1_000);
    expect(parseEtimeToMs("23:59:59")).toBe((23 * 3_600 + 59 * 60 + 59) * 1_000);
  });

  test("parses D-HH:MM:SS format", () => {
    expect(parseEtimeToMs("1-00:00:00")).toBe(86_400_000);
    expect(parseEtimeToMs("2-03:04:05")).toBe((2 * 86_400 + 3 * 3_600 + 4 * 60 + 5) * 1_000);
  });

  test("returns null for malformed etime values", () => {
    expect(parseEtimeToMs("")).toBeNull();
    expect(parseEtimeToMs("abc")).toBeNull();
    expect(parseEtimeToMs("2-05:30")).toBeNull();
    expect(parseEtimeToMs("10")).toBeNull();
  });
});
