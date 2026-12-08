import { describe, expect, test } from "bun:test";
import { localModelLabel, resolveModelDisplay } from "../src/lib/models.ts";

describe("web model labels", () => {
  test("labels known local MLX models and humanizes unknown repos", () => {
    expect(localModelLabel("mlx-community/gemma-4-26b-a4b-it-4bit")).toBe("Gemma 4 26B A4B");
    expect(localModelLabel("mlx-community/gemma-4-12B-it-8bit")).toBe("Gemma 4 12B");
    expect(localModelLabel("mlx-community/gemma-4-e4b-it-OptiQ-4bit")).toBe(
      "Gemma 4 E4B OptiQ",
    );
    expect(localModelLabel("mlx-community/flux-3-image-klein-pup-4bit")).toBe(
      "FLUX 3 Klein PUP 4bit",
    );
    expect(localModelLabel("org/custom-model")).toBe("Custom Model");
    expect(localModelLabel(undefined)).toBe("Local MLX");
  });

  test("resolves local and cloud display metadata", () => {
    expect(
      resolveModelDisplay("chat", "local", true, "deepseek-flash", undefined, "mlx/gemma-4-e4b"),
    ).toEqual({
      shortName: "Gemma 4 E4B OptiQ",
      fullModel: "mlx/gemma-4-e4b",
      source: "MLX",
    });

    expect(resolveModelDisplay("chat", "cloud-fast", true, "deepseek-flash")).toEqual({
      shortName: "DeepSeek V4.1 Flash",
      fullModel: "deepseek-flash",
      source: "DeepSeek",
    });

    expect(
      resolveModelDisplay("chat", "cloud-fast", true, "deepseek-v4-pro", "deepseek"),
    ).toEqual({
      shortName: "DeepSeek V4 Pro",
      fullModel: "deepseek-v4-pro",
      source: "DeepSeek",
    });
  });
});
