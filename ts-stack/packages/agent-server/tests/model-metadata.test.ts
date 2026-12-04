import { describe, expect, test } from "bun:test";
import {
  extractModelMetadata,
  toOpencodeCapabilities,
} from "../src/engines/model-metadata.ts";

describe("provider model metadata", () => {
  test("extracts DeepSeek-style context, output and modalities", () => {
    const metadata = extractModelMetadata(
      {
        object: "list",
        data: [
          {
            id: "deepseek-flash",
            name: "DeepSeek-V4.1-Flash",
            context_window: 1_048_576,
            max_output_tokens: 393_216,
            input_modalities: ["text", "image"],
            output_modalities: ["text"],
          },
        ],
      },
      "deepseek-flash",
    );

    expect(metadata).toEqual({
      contextWindow: 1_048_576,
      maxOutputTokens: 393_216,
      inputModalities: ["text", "image"],
      outputModalities: ["text"],
    });
  });

  test("supports alternative OpenAI-compatible field names", () => {
    const metadata = extractModelMetadata(
      {
        data: [
          {
            id: "mlx-model",
            context_length: 32_768,
            max_completion_tokens: 8_192,
            architecture: { modalities: { input: ["text"], output: ["text"] } },
            capabilities: { tools: true, temperature: false },
          },
        ],
      },
      "mlx-model",
    );

    expect(metadata).toEqual({
      contextWindow: 32_768,
      maxOutputTokens: 8_192,
      inputModalities: ["text"],
      outputModalities: ["text"],
      supportsTools: true,
      supportsTemperature: false,
    });
  });

  test("returns null when the model or catalog is missing", () => {
    expect(extractModelMetadata({ data: [{ id: "other" }] }, "deepseek-flash")).toBeNull();
    expect(extractModelMetadata({ models: [] }, "deepseek-flash")).toBeNull();
    expect(extractModelMetadata(null, "deepseek-flash")).toBeNull();
  });

  test("builds OpenCode capabilities with safe defaults", () => {
    expect(toOpencodeCapabilities(null)).toEqual({
      tools: true,
      temperature: true,
      input: ["text"],
      output: ["text"],
    });
    expect(
      toOpencodeCapabilities({
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        supportsTools: false,
      }),
    ).toEqual({
      tools: false,
      temperature: true,
      input: ["text", "image"],
      output: ["text"],
    });
  });
});
