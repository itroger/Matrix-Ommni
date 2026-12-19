import { describe, expect, test } from "bun:test";
import {
  isLocalMlxModelReady,
  localMlxChannel,
  localMlxChannelLabel,
  localMlxRuntimeState,
  requiresVlmChannel,
} from "../src/local-mlx.ts";

const MUSE = "mlx-community/Muse-Glimmer-1.5-30B-MLX-4bit";
const GEMMA = "mlx-community/gemma-4-12B-it-8bit";

describe("local MLX channel routing", () => {
  test("routes Muse-Glimmer to the VLM channel and text models to the text channel", () => {
    expect(requiresVlmChannel(MUSE)).toBe(true);
    expect(localMlxChannel(MUSE)).toBe("mlx-vlm");
    expect(localMlxChannel(GEMMA)).toBe("mlx");
  });

  test("honors explicit VLM models published in the health registry", () => {
    const registry = [{ kind: "vlm", modelId: "org/custom-vlm" }];
    expect(localMlxChannel("org/custom-vlm", { modelRegistry: registry })).toBe("mlx-vlm");
    expect(localMlxChannel(GEMMA, { modelRegistry: registry })).toBe("mlx");
  });

  test("reports runtime readiness when only the VLM channel is online", () => {
    const state = localMlxRuntimeState({
      mlxLocal: { ok: false },
      mlxVlm: { ok: true },
    });
    expect(state).toEqual({ ready: true, localReady: false, vlmReady: true });
    expect(localMlxChannelLabel(state)).toBe("VLM");

    expect(localMlxRuntimeState({ mlxLocal: { ok: true }, mlxVlm: { ok: true } })).toEqual({
      ready: true,
      localReady: true,
      vlmReady: true,
    });
    expect(localMlxChannelLabel({ localReady: true, vlmReady: true })).toBe("text+VLM");
    expect(localMlxChannelLabel({ localReady: true, vlmReady: false })).toBe("text");
    expect(localMlxChannelLabel({ localReady: false, vlmReady: false })).toBe("none");
  });

  test("checks model readiness against its own channel", () => {
    const vlmOnly = { mlxLocal: { ok: false }, mlxVlm: { ok: true } };
    expect(isLocalMlxModelReady(vlmOnly, MUSE)).toBe(true);
    expect(isLocalMlxModelReady(vlmOnly, GEMMA)).toBe(false);

    const textOnly = { mlxLocal: { ok: true }, mlxVlm: { ok: false } };
    expect(isLocalMlxModelReady(textOnly, MUSE)).toBe(false);
    expect(isLocalMlxModelReady(textOnly, GEMMA)).toBe(true);

    const missingVlm = { mlxLocal: { ok: true } };
    expect(isLocalMlxModelReady(missingVlm, MUSE)).toBe(false);
    expect(isLocalMlxModelReady(null, GEMMA)).toBe(false);
  });
});
