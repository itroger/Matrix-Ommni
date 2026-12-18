import { describe, expect, test } from "bun:test";
import { loadCoreConfig, type ResolvedModel } from "@matrix-agent/core-infra";
import type { Session } from "@matrix-agent/shared-types";
import type { CodingTask } from "../src/opencode/execution/coding-executor.ts";
import { OpenCodeV2Engine } from "../src/opencode/execution/engine.ts";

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
  test("coalesces concurrent probes and never probes a disabled service", async () => {
    for (const enabled of ["true", "false"]) {
      const engine = new OpenCodeV2Engine({
        config: loadCoreConfig({ OPENCODE_ENABLED: enabled }),
      } as never);
      let probes = 0;
      engine.checkHealth = async () => {
        probes++;
        return { ok: false };
      };
      expect(await Promise.all([engine.available(), engine.available()])).toEqual([false, false]);
      expect(await engine.available()).toBe(false);
      expect(probes).toBe(enabled === "true" ? 1 : 0);
    }
  });

  for (const phase of ["preparing", "running", "failed"] as const) {
    test(`isolates ephemeral cleanup when task is ${phase}`, async () => {
      const calls: string[] = [];
      const engine = new OpenCodeV2Engine({ config: loadCoreConfig({}) } as never);
      const started = Promise.withResolvers<void>();
      const controller = new AbortController();
      const client = {
        event: {
          async *subscribe({ signal }: { signal: AbortSignal }) {
            yield { type: "connected" };
            if (!signal.aborted)
              await new Promise<void>((resolve) =>
                signal.addEventListener("abort", () => resolve(), { once: true }),
              );
          },
        },
        session: {
          create: async () => {
            calls.push("create");
            return { id: "ses_task" };
          },
          prompt: async (_input: unknown, { signal }: { signal: AbortSignal }) => {
            calls.push("prompt");
            started.resolve();
            if (phase === "failed") throw new Error("dispatch failed");
            await new Promise<void>((_, reject) =>
              signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
            );
          },
          interrupt: async ({ sessionID }: { sessionID: string }) => {
            calls.push(`interrupt ${sessionID}`);
          },
          remove: async ({ sessionID }: { sessionID: string }) => {
            calls.push(`remove ${sessionID}`);
          },
          diff: async () => [],
          context: async () => [],
        },
      };
      // Stub provider registration and discovery only. Exercise the real SDK adapter and runner.
      Object.assign(engine, {
        prepareExecution: async () => ({ workspacePath: "/tmp", openCodeModel: {} }),
        resolveClient: async () => {
          calls.push("resolve");
          return client;
        },
      });
      const pending = engine.execute(task, {
        session: { ...session, opencodeSessionId: "ses_persistent" },
        assistantMessageId: "test",
        signal: controller.signal,
        parentModel,
      });
      if (phase === "preparing") {
        await engine.cancel(task.id);
      } else if (phase === "running") {
        await started.promise;
        controller.abort();
      }
      await expect(pending).rejects.toThrow(phase === "failed" ? /dispatch failed/ : /abort/i);
      await engine.cancel(task.id);
      expect(calls).toEqual(
        phase === "preparing"
          ? []
          : [
              "resolve",
              "create",
              "prompt",
              ...(phase === "running" ? ["interrupt ses_task"] : []),
              "remove ses_task",
            ],
      );
    });
  }

  test("reports unavailable and throws a clear error when OpenCode Serve is offline", async () => {
    const engine = new OpenCodeV2Engine({
      config: loadCoreConfig({ OPENCODE_SERVER_URL: "http://127.0.0.1:9" }),
      modelRouter: {
        resolve: () => parentModel,
        executeWithGuard: async (_resolved: unknown, _label: string, fn: () => Promise<unknown>) =>
          fn(),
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
    await expect(
      engine.execute(task, {
        session,
        assistantMessageId: "assistant-2",
        signal: new AbortController().signal,
        parentModel,
      }),
    ).rejects.toThrow(/does not fall back to a substitute coding engine/);
  });
});
