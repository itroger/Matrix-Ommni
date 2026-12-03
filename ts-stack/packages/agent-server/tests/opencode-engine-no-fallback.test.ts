import { describe, expect, test } from "bun:test";
import type { SendMessageRequest, Session } from "@matrix-agent/shared-types";
import { loadCoreConfig } from "@matrix-agent/core-infra";
import { OpenCodeV2Engine } from "../src/engines/opencode-engine.ts";

const NOW = new Date().toISOString();

const session: Session = {
  id: "11111111-1111-4111-8111-111111111111",
  mode: "code",
  title: "No fallback",
  workspacePath: "/tmp",
  mastraThreadId: "mastra-1",
  opencodeSessionId: null,
  modelTier: "cloud-fast",
  createdAt: NOW,
  updatedAt: NOW,
};

const request: SendMessageRequest = { content: "explain this repo", platform: "web" };

describe("Code mode has no streamText fallback", () => {
  test("throws a clear error when OpenCode Serve is unavailable", async () => {
    const engine = new OpenCodeV2Engine({
      config: loadCoreConfig({ OPENCODE_SERVER_URL: "http://127.0.0.1:9" }),
      modelRouter: {
        resolve: () => ({
          provider: "vercel-ai-gateway",
          modelId: "deepseek/test",
          isLocal: false,
          model: {},
        }),
        executeWithGuard: async (
          _resolved: unknown,
          _label: string,
          fn: () => Promise<unknown>,
        ) => fn(),
      },
      store: {},
      approvalGate: {},
      memoryBridge: { getPromptContext: async () => "" },
      bus: { emit: () => {} },
    } as never);

    (engine as unknown as { checkHealth: () => Promise<unknown> }).checkHealth = async () => ({
      ok: false,
      error: "connection refused",
    });

    await expect(
      engine.handleMessage(session, request, "assistant-1", new AbortController().signal),
    ).rejects.toThrow(/OpenCode Serve is unavailable/);
  });
});
