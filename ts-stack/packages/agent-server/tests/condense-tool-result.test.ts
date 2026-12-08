import { describe, expect, test } from "bun:test";
import { condenseToolResultForModel } from "../src/engines/mastra-engine.ts";

/** Approximates one image.generate result: metadata plus a megabyte of base64. */
function imageResult(dataLength = 2_000_000) {
  return {
    kind: "image",
    mimeType: "image/png",
    filename: "flux-20261209-010404.png",
    path: "/Users/x/Library/Application Support/matrix-agent/images/flux-20261209-010404.png",
    url: "/images/flux-20261209-010404.png",
    width: 1024,
    height: 1024,
    prompt: "faroe islands wallpaper",
    upsampled: true,
    final_prompt: "a windswept cliff...",
    generation_time: 92.4,
    data: "iVBORw0KGgo".repeat(dataLength / 11),
  };
}

describe("condenseToolResultForModel", () => {
  test("strips the inline base64 payload from image results and points at the saved file", () => {
    const original = imageResult();
    const condensed = condenseToolResultForModel(original) as Record<string, unknown>;

    expect(typeof condensed.data).toBe("undefined");
    expect(condensed.filename).toBe(original.filename);
    expect(condensed.path).toBe(original.path);
    expect(condensed.width).toBe(1024);
    expect(String(condensed.note)).toContain("omitted");
    expect(String(condensed.note)).toContain(original.path);
    // The caller's original object (still needed for the transcript) is untouched.
    expect(original.data.length).toBeGreaterThan(1_000_000);
  });

  test("keeps small textual results verbatim", () => {
    const small = { kind: "text", data: "short payload", mimeType: "text/plain" };
    expect(condenseToolResultForModel(small)).toBe(small);
  });

  test("passes through non-object and array results untouched", () => {
    expect(condenseToolResultForModel(null)).toBeNull();
    expect(condenseToolResultForModel("done")).toBe("done");
    expect(condenseToolResultForModel([1, 2, 3])).toEqual([1, 2, 3]);
  });
});
