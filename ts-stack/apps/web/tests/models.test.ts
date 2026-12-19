import { describe, expect, test } from "bun:test";
import {
  isLocalMlxModelReady,
  localMlxChannelLabel,
  localMlxRuntimeState,
} from "@matrix-agent/shared-types";
import { FluxIcon, GemmaIcon, MuseIcon, modelBrandIcon } from "../src/components/icons.tsx";
import { localModelLabel, resolveModelDisplay } from "../src/lib/models.ts";

describe("web model labels", () => {
  test("labels known local MLX models and humanizes unknown repos", () => {
    expect(localModelLabel("mlx-community/Muse-Glimmer-1.5-30B-MLX-4bit")).toBe(
      "Muse Glimmer 1.5 30B",
    );
    expect(localModelLabel("mlx-community/gemma-4-26b-a4b-it-4bit")).toBe("Gemma 4 26B A4B");
    expect(localModelLabel("mlx-community/gemma-4-12B-it-8bit")).toBe("Gemma 4 12B");
    expect(localModelLabel("mlx-community/gemma-4-e4b-it-OptiQ-4bit")).toBe("Gemma 4 E4B OptiQ");
    expect(localModelLabel("mlx-community/flux-3-image-klein-pup-4bit")).toBe(
      "FLUX 3 Klein PUP 4bit",
    );
    expect(localModelLabel("org/custom-model")).toBe("Custom Model");
    expect(localModelLabel(undefined)).toBe("Local MLX");
  });

  test("resolves local and cloud display metadata", () => {
    expect(resolveModelDisplay("local", "deepseek-flash", "mlx/gemma-4-e4b")).toEqual({
      shortName: "Gemma 4 E4B OptiQ",
      fullModel: "mlx/gemma-4-e4b",
      source: "MLX",
    });

    expect(resolveModelDisplay("cloud-fast", "deepseek-flash")).toEqual({
      shortName: "DeepSeek V4.1 Flash",
      fullModel: "deepseek-flash",
      source: "DeepSeek",
    });

    expect(resolveModelDisplay("cloud-fast", "deepseek-v4-pro")).toEqual({
      shortName: "DeepSeek V4 Pro",
      fullModel: "deepseek-v4-pro",
      source: "DeepSeek",
    });
  });

  test("maps FLUX models to the Black Forest Labs mark, not the Gemma fallback", () => {
    expect(modelBrandIcon("MLX", "mlx-community/flux-3-image-klein-pup-4bit")).toBe(FluxIcon);
    expect(modelBrandIcon("MLX", "mlx-community/flux-3-image-klein-bf16")).toBe(FluxIcon);
    expect(modelBrandIcon("MLX", "mlx-community/gemma-4-12B-it-8bit")).toBe(GemmaIcon);
  });

  test("maps Muse models to the official Muse mark", () => {
    expect(modelBrandIcon("MLX", "mlx-community/Muse-Glimmer-1.5-30B-MLX-4bit")).toBe(MuseIcon);
  });

  test("shows MLX runtime and model readiness from the matching channel", () => {
    const vlmOnly = {
      mlxLocal: { ok: false, latencyMs: 0 },
      mlxVlm: { ok: true, latencyMs: 1 },
    };
    const status = localMlxRuntimeState(vlmOnly);
    expect(status.ready).toBe(true);
    expect(localMlxChannelLabel(status)).toBe("VLM");
    expect(isLocalMlxModelReady(vlmOnly, "mlx-community/Muse-Glimmer-1.5-30B-MLX-4bit")).toBe(true);
    expect(isLocalMlxModelReady(vlmOnly, "mlx-community/gemma-4-12B-it-8bit")).toBe(false);
  });
});
