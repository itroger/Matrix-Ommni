import { describe, expect, test } from "bun:test";
import { formatLiveDuration } from "../src/live-duration.tsx";

describe("formatLiveDuration", () => {
  test("ticks with 0.1s precision under a minute", () => {
    expect(formatLiveDuration(0)).toBe("0.0s");
    expect(formatLiveDuration(320)).toBe("0.3s");
    expect(formatLiveDuration(12_345)).toBe("12.3s");
    expect(formatLiveDuration(59_940)).toBe("59.9s");
    // Rounds up across the boundary instead of flashing "60.0s".
    expect(formatLiveDuration(59_960)).toBe("1m 0s");
  });

  test("switches to minutes at the minute boundary", () => {
    expect(formatLiveDuration(60_000)).toBe("1m 0s");
    expect(formatLiveDuration(83_000)).toBe("1m 23s");
    expect(formatLiveDuration(3_600_000)).toBe("60m 0s");
  });

  test("never renders a negative duration (clock skew / future timestamps)", () => {
    expect(formatLiveDuration(-500)).toBe("0.0s");
  });
});
