import { describe, expect, test } from "bun:test";
import type { Session } from "@matrix-agent/shared-types";
import { loadCoreConfig, type ResolvedModel } from "@matrix-agent/core-infra";
import type { CodingTask } from "../src/engines/coding-executor.ts";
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

const parentModel: ResolvedModel = {
  provider: "deepseek",
  modelId: "deepseek/test",
  isLocal: false,
  model: {} as never,
};

const task: CodingTask = {
  id: "task-1",
  prompt: "explain this repo",
  workspacePath: "/tmp",
  platform: "web",
};

describe("OpenCode CodingExecutor has no silent fallback", () => {
  test("reports unavailable and throws a clear error when OpenCode Serve is offline", async () => {
    const engine = new OpenCodeV2Engine({
      config: loadCoreConfig({ OPENCODE_SERVER_URL: "http://127.0.0.1:9" }),
      modelRouter: {
        resolve: () => parentModel,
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

    expect(await engine.available()).toBe(false);
    await expect(
      engine.execute(task, {
        session,
        assistantMessageId: "assistant-1",
        signal: new AbortController().signal,
        parentModel,
      }),
    ).rejects.toThrow(/OpenCode Serve is unavailable/);
  });
});
