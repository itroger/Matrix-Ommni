import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadCoreConfig, type MatrixPostgresStore } from "@matrix-agent/core-infra";
import type {
  ApprovalRequest,
  ApprovalStatus,
  Session,
  SessionCommandRequest,
  SessionSkillRequest,
} from "@matrix-agent/shared-types";
import { Hono } from "hono";
import { ApprovalGate } from "../src/approval/gate.ts";
import { SSEEventBus } from "../src/bus/sse-bus.ts";
import type { OpenCodeV2Engine } from "../src/opencode/execution/engine.ts";
import { registerOpenCodeRoutes } from "../src/routes/opencode-routes.ts";
import type { TurnIntent } from "../src/turns/intent.ts";
import { buildUserMessageMetadata } from "../src/turns/message-metadata.ts";
import { SessionTurnQueue, type SessionTurnQueueOptions } from "../src/turns/turn-queue.ts";
import { recoverTurnIntent } from "../src/turns/turn-queue-durable.ts";

describe("OpenCode HTTP routes", () => {
  let rootDir: string;
  let workspaceDir: string;
  let outsideDir: string;

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), "matrix-opencode-routes-"));
    workspaceDir = join(rootDir, "allowed", "repo");
    outsideDir = join(rootDir, "outside");
    mkdirSync(workspaceDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(workspaceDir, "README.md"), "# Repo\n");
    writeFileSync(join(workspaceDir, ".env"), "SECRET=1\n");
  });

  afterEach(() => {
    rmSync(rootDir, { recursive: true, force: true });
  });

  function buildTestApp(
    overrides?: Record<string, string>,
    options?: {
      approved?: boolean;
      writeError?: Error;
      deferApproval?: boolean;
      useRealApprovalGate?: boolean;
      queueOptions?: SessionTurnQueueOptions;
    },
  ) {
    const now = new Date().toISOString();
    const sessions = new Map<string, Session>([
      [
        "code-sess",
        {
          id: "code-sess",
          mode: "code",
          title: "Code Session",
          workspacePath: workspaceDir,
          mastraThreadId: null,
          opencodeSessionId: "ses_remote_1",
          modelTier: "local",
          createdAt: now,
          updatedAt: now,
        },
      ],
      [
        "chat-sess",
        {
          id: "chat-sess",
          mode: "chat",
          title: "Chat Session",
          workspacePath: null,
          mastraThreadId: "thread_1",
          opencodeSessionId: null,
          modelTier: "local",
          createdAt: now,
          updatedAt: now,
        },
      ],
    ]);

    const appendedMessages: Array<Record<string, unknown>> = [];
    const approvalCalls: Array<Record<string, unknown>> = [];
    const approvalResolvers: Array<() => void> = [];
    const approvalRequests: ApprovalRequest[] = [];
    const writtenPaths: string[] = [];
    const commandCalls: Array<{ sessionId: string; input: SessionCommandRequest }> = [];
    const skillActivateCalls: Array<{ sessionId: string; input: SessionSkillRequest }> = [];
    const skillResumeCalls: Array<{ sessionId: string; input: SessionSkillRequest }> = [];

    let messageSeq = 0;
    const store = {
      getSession: async (id: string) => sessions.get(id) ?? null,
      appendMessage: async (msg: Record<string, unknown>) => {
        messageSeq += 1;
        const stored = { id: `msg-${messageSeq}`, ...msg };
        appendedMessages.push(stored);
        return stored;
      },
      updateMessageMetadata: async (messageId: string, patch: Record<string, unknown>) => {
        const found = appendedMessages.find((msg) => msg.id === messageId);
        if (found) {
          found.metadata = { ...((found.metadata as Record<string, unknown>) ?? {}), ...patch };
        }
        return found ?? null;
      },
      deleteMessagesByIds: async (sessionId: string, ids: string[]) => {
        const idSet = new Set(ids);
        for (let i = appendedMessages.length - 1; i >= 0; i -= 1) {
          const msg = appendedMessages[i]!;
          if (msg.sessionId === sessionId && idSet.has(String(msg.id))) {
            appendedMessages.splice(i, 1);
          }
        }
        return ids.length;
      },
      createApprovalRequest: async (input: {
        sessionId: string;
        engine: "mastra" | "opencode";
        toolName: string;
        riskLevel: ApprovalRequest["riskLevel"];
        summary: string;
        payload: Record<string, unknown>;
        expiresAt?: Date | null;
      }) => {
        const request: ApprovalRequest = {
          id: crypto.randomUUID(),
          sessionId: input.sessionId,
          engine: input.engine,
          toolName: input.toolName,
          riskLevel: input.riskLevel,
          summary: input.summary,
          payload: input.payload,
          status: "pending",
          decidedByPlatform: null,
          reason: null,
          expiresAt: input.expiresAt ? input.expiresAt.toISOString() : null,
          createdAt: new Date().toISOString(),
          decidedAt: null,
        };
        approvalRequests.push(request);
        return request;
      },
      resolveApprovalRequest: async (input: {
        id: string;
        status: Exclude<ApprovalStatus, "pending">;
        reason?: string | null;
        decidedByPlatform?: ApprovalRequest["decidedByPlatform"];
      }) => {
        const request = approvalRequests.find((item) => item.id === input.id);
        if (!request || request.status !== "pending") return null;
        request.status = input.status;
        request.reason = input.reason ?? null;
        request.decidedByPlatform = input.decidedByPlatform ?? request.decidedByPlatform;
        request.decidedAt = new Date().toISOString();
        return { ...request };
      },
    } as unknown as MatrixPostgresStore;

    const opencodeEngine = {
      listCommands: async () => [{ name: "review", description: "Code review" }],
      listSkills: async () => [
        {
          id: "skill-1",
          name: "tdd",
          description: "Test driven development",
          autoinvoke: false,
          path: join(workspaceDir, ".opencode/skills/tdd/SKILL.md"),
          content: "# TDD",
        },
      ],
      readSkillFile: async (skillId: string, path: string) => {
        if (skillId === "missing") {
          const err = new Error("Skill not found");
          err.name = "SkillNotFoundError";
          throw err;
        }
        return {
          path,
          content: `content of ${skillId}:${path}`,
          encoding: "utf8" as const,
          sizeBytes: 24,
        };
      },
      listReferences: async () => [
        {
          name: "spec",
          path: join(workspaceDir, "docs"),
          source: { type: "local" as const, path: join(workspaceDir, "docs") },
        },
      ],
      findFiles: async ({ query }: { query: string }) => [
        { path: `${query}.ts`, type: "file" as const },
      ],
      listFiles: async () => [
        { path: "README.md", type: "file" as const },
        { path: "src", type: "directory" as const },
      ],
      readFile: async (path: string) => ({
        path,
        content: "# Repo\n",
        encoding: "utf8" as const,
        sizeBytes: 7,
      }),
      writeFile: async (path: string) => {
        if (options?.writeError) throw options.writeError;
        writtenPaths.push(path);
        return { path: join(workspaceDir, path) };
      },
      handleCommand: async (session: Session, input: SessionCommandRequest) => {
        commandCalls.push({ sessionId: session.id, input });
      },
      activateSkill: async (session: Session, input: SessionSkillRequest) => {
        skillActivateCalls.push({ sessionId: session.id, input });
        return { opencodeSessionId: "ses_remote_1" };
      },
      handleSkillResume: async (session: Session, input: SessionSkillRequest) => {
        skillResumeCalls.push({ sessionId: session.id, input });
      },
    } as unknown as OpenCodeV2Engine;

    const persistIntentMessage = async (
      session: Session,
      intent: TurnIntent,
      turnId: string,
      turnState: "queued" | "running",
      enqueuedAt?: string,
      clientRequestId?: string,
    ) => {
      const stored = await store.appendMessage({
        sessionId: session.id,
        role: "user",
        mode: intent.kind === "message" ? "chat" : "code",
        platform: intent.platform,
        content: intent.content,
        metadata: buildUserMessageMetadata(intent, turnId, turnState, {
          ...(enqueuedAt ? { enqueuedAt } : {}),
          ...(clientRequestId ? { clientRequestId } : {}),
        }),
      });
      return stored?.id;
    };

    const turns = new SessionTurnQueue(
      {
        getSession: (id) => store.getSession(id),
        appendUserMessage: async (session, intent, turnId) => {
          await persistIntentMessage(session, intent, turnId, "running");
        },
        persistQueuedMessage: async (session, intent, turnId, clientRequestId, options) => ({
          id: await persistIntentMessage(
            session,
            intent,
            turnId,
            "queued",
            options?.enqueuedAt,
            clientRequestId,
          ),
        }),
        findByClientRequestId: async (sessionId, clientRequestId) => {
          const found = appendedMessages.find(
            (msg) =>
              msg.sessionId === sessionId &&
              msg.role === "user" &&
              (msg.metadata as Record<string, unknown> | undefined)?.clientRequestId ===
                clientRequestId,
          );
          if (!found) return null;
          const meta = (found.metadata ?? {}) as Record<string, unknown>;
          return {
            turnId: typeof meta.turnId === "string" && meta.turnId ? meta.turnId : String(found.id),
            messageId: String(found.id),
            intent: recoverTurnIntent(found as never),
          };
        },
        markTurnState: async (messageId, state, extraMetadata) => {
          await store.updateMessageMetadata(messageId, {
            turnState: state,
            ...(extraMetadata ?? {}),
          });
        },
        dropQueuedMessages: async (sessionId, messageIds) => {
          await store.deleteMessagesByIds(sessionId, messageIds);
        },
        runTurn: async (session, intent, assistantMessageId, signal) => {
          if (intent.kind === "opencode.command") {
            await opencodeEngine.handleCommand(session, intent.command, assistantMessageId, signal);
          } else if (intent.kind === "opencode.skill") {
            await opencodeEngine.handleSkillResume(
              session,
              intent.skill,
              assistantMessageId,
              signal,
            );
          }
        },
        onTurnError: () => {},
        onSessionIdle: () => {},
      },
      options?.queueOptions,
    );

    const config = loadCoreConfig({
      ...process.env,
      OMNI_WORKSPACE_ROOTS: join(rootDir, "allowed"),
      OPENCODE_DEFAULT_WORKSPACE: workspaceDir,
      ...(overrides ?? {}),
    });

    const app = new Hono();
    const realApprovalGate = options?.useRealApprovalGate
      ? new ApprovalGate(store, new SSEEventBus())
      : null;
    const approvalGate = realApprovalGate ?? {
      requireApproval: async (input: Record<string, unknown>) => {
        approvalCalls.push(input);
        if (options?.deferApproval) {
          await new Promise<void>((resolve) => {
            approvalResolvers.push(resolve);
          });
        }
        return { approved: options?.approved ?? true };
      },
    };
    registerOpenCodeRoutes(app, "/api/mastra/matrix", {
      config,
      store,
      opencodeEngine,
      turns,
      approvalGate: approvalGate as never,
    });

    const requestJson = async <T>(path: string, init?: RequestInit): Promise<T> => {
      const res = await app.request(`/api/mastra/matrix/${path}`, init);
      expect(res.ok).toBe(true);
      return (await res.json()) as T;
    };

    return {
      app,
      requestJson,
      appendedMessages,
      approvalCalls,
      approvalRequests,
      approvalGate: realApprovalGate,
      turns,
      releaseApproval: () => {
        while (approvalResolvers.length > 0) approvalResolvers.shift()!();
      },
      writtenPaths,
      commandCalls,
      skillActivateCalls,
      skillResumeCalls,
    };
  }

  test("global disable blocks discovery and native execution before enqueue", async () => {
    const { app, appendedMessages } = buildTestApp({ OPENCODE_ENABLED: "false" });
    for (const path of [
      "opencode/commands",
      "sessions/code-sess/command",
      "sessions/code-sess/skill",
    ]) {
      const result = await app.request("/api/mastra/matrix/" + path, {
        method: path.startsWith("sessions") ? "POST" : "GET",
      });
      expect(result.status).toBe(503);
    }
    expect(appendedMessages).toHaveLength(0);
  });

  test("lists commands, skills, skill files, references, and fs via OpenCode routes", async () => {
    const { requestJson } = buildTestApp();
    const ws = encodeURIComponent(workspaceDir);

    const { commands } = await requestJson<{
      commands: Array<{ name: string; description: string }>;
    }>(`opencode/commands?workspace=${ws}`);
    expect(commands).toEqual([{ name: "review", description: "Code review" }]);

    const { skills } = await requestJson<{ skills: Array<{ id: string }> }>(
      `opencode/skills?workspace=${ws}`,
    );
    expect(skills).toHaveLength(1);
    expect(skills[0]!.id).toBe("skill-1");

    const skillFile = await requestJson<{ content: string }>(
      `opencode/skills/skill-1/file?path=notes.md&workspace=${ws}`,
    );
    expect(skillFile.content).toBe("content of skill-1:notes.md");

    const { references } = await requestJson<{ references: Array<{ name: string }> }>(
      `opencode/references?workspace=${ws}`,
    );
    expect(references).toHaveLength(1);
    expect(references[0]!.name).toBe("spec");

    const { entries: found } = await requestJson<{
      entries: Array<{ path: string; type: string }>;
    }>(`opencode/fs/find?query=index&type=file&limit=10&workspace=${ws}`);
    expect(found).toEqual([{ path: "index.ts", type: "file" }]);

    const { entries: listed } = await requestJson<{
      entries: Array<{ path: string; type: string }>;
    }>(`opencode/fs/list?path=.&workspace=${ws}`);
    expect(listed).toEqual([
      { path: "README.md", type: "file" },
      { path: "src", type: "directory" },
    ]);

    const read = await requestJson<{ content: string }>(
      `opencode/fs/read?path=README.md&workspace=${ws}`,
    );
    expect(read.content).toBe("# Repo\n");

    const written = await requestJson<{ path: string }>("opencode/fs/write", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        workspace: workspaceDir,
        sessionId: "code-sess",
        path: "notes.txt",
        content: "hello",
        encoding: "utf8",
      }),
    });
    expect(written.path).toBe(join(workspaceDir, "notes.txt"));
  });

  test("enforces workspace root, path traversal, and sensitive file security boundaries", async () => {
    const { app } = buildTestApp();

    const outsideQs = `workspace=${encodeURIComponent(outsideDir)}`;
    expect((await app.request(`/api/mastra/matrix/opencode/commands?${outsideQs}`)).status).toBe(
      403,
    );
    expect((await app.request(`/api/mastra/matrix/opencode/skills?${outsideQs}`)).status).toBe(403);
    expect((await app.request(`/api/mastra/matrix/opencode/references?${outsideQs}`)).status).toBe(
      403,
    );
    expect(
      (await app.request(`/api/mastra/matrix/opencode/fs/find?query=a&${outsideQs}`)).status,
    ).toBe(403);
    expect((await app.request(`/api/mastra/matrix/opencode/fs/list?${outsideQs}`)).status).toBe(
      403,
    );
    expect(
      (await app.request(`/api/mastra/matrix/opencode/fs/read?path=README.md&${outsideQs}`)).status,
    ).toBe(403);

    // Path traversal blocked on fs/list, fs/read, fs/write, and skills/:id/file
    expect(
      (await app.request("/api/mastra/matrix/opencode/fs/list?path=../../outside")).status,
    ).toBe(403);
    expect(
      (await app.request("/api/mastra/matrix/opencode/fs/read?path=../../outside/a.txt")).status,
    ).toBe(403);
    expect(
      (await app.request("/api/mastra/matrix/opencode/skills/skill-1/file?path=../secret.txt"))
        .status,
    ).toBe(403);

    // Sensitive files (.env) blocked on read & write
    expect((await app.request("/api/mastra/matrix/opencode/fs/read?path=.env")).status).toBe(403);
    expect(
      (await app.request("/api/mastra/matrix/opencode/skills/skill-1/file?path=.env")).status,
    ).toBe(403);
    expect(
      (
        await app.request("/api/mastra/matrix/opencode/fs/write", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sessionId: "code-sess", path: ".env", content: "HACK=1" }),
        })
      ).status,
    ).toBe(403);

    // NotFound error mapping
    expect(
      (await app.request("/api/mastra/matrix/opencode/skills/missing/file?path=SKILL.md")).status,
    ).toBe(404);

    // Validation errors
    expect((await app.request("/api/mastra/matrix/opencode/fs/find")).status).toBe(400);
    expect(
      (await app.request("/api/mastra/matrix/opencode/fs/find?query=a&limit=999")).status,
    ).toBe(400);
    expect((await app.request("/api/mastra/matrix/opencode/fs/read")).status).toBe(400);
  });

  test("unified file policy rejects symlinks/sensitive paths and denied or failed writes leave files intact", async () => {
    writeFileSync(join(workspaceDir, "keep.txt"), "original");
    symlinkSync(join(workspaceDir, "README.md"), join(workspaceDir, "readme-link.md"));
    symlinkSync(join(workspaceDir, ".env"), join(workspaceDir, "env-link.md"));

    const {
      app,
      writtenPaths,
      skillActivateCalls: _unused,
      skillResumeCalls: _unused2,
    } = buildTestApp();
    for (const path of ["readme-link.md", "env-link.md", ".env", "../outside/a.txt"]) {
      const read = await app.request(
        `/api/mastra/matrix/opencode/fs/read?workspace=${encodeURIComponent(workspaceDir)}&path=${encodeURIComponent(path)}`,
      );
      expect(read.status).toBe(403);
    }
    const listLink = await app.request(
      `/api/mastra/matrix/opencode/fs/list?workspace=${encodeURIComponent(workspaceDir)}&path=readme-link.md`,
    );
    expect(listLink.status).toBe(403);

    const readme = await app.request(
      `/api/mastra/matrix/opencode/fs/read?workspace=${encodeURIComponent(workspaceDir)}&path=README.md`,
    );
    expect(readme.status).toBe(200);

    const writeBody = {
      workspace: workspaceDir,
      sessionId: "code-sess",
      path: "keep.txt",
      content: "changed",
      encoding: "utf8",
    };
    const denied = buildTestApp(undefined, { approved: false });
    const deniedRes = await denied.app.request("/api/mastra/matrix/opencode/fs/write", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(writeBody),
    });
    expect(deniedRes.status).toBe(403);
    expect(readFileSync(join(workspaceDir, "keep.txt"), "utf8")).toBe("original");
    expect(denied.writtenPaths).toEqual([]);

    const missingSession = await app.request("/api/mastra/matrix/opencode/fs/write", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...writeBody, sessionId: undefined }),
    });
    expect(missingSession.status).toBe(400);

    const failed = buildTestApp(undefined, {
      writeError: new Error("OpenCode remote write failed"),
    });
    const failedRes = await failed.app.request("/api/mastra/matrix/opencode/fs/write", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(writeBody),
    });
    expect(failedRes.status).toBe(502);
    expect(readFileSync(join(workspaceDir, "keep.txt"), "utf8")).toBe("original");
    expect(writtenPaths).toEqual([]);
  });

  test("dispatches session.command and session.skill (immediate & resume) on Code sessions", async () => {
    const {
      app,
      requestJson,
      appendedMessages,
      commandCalls,
      skillActivateCalls,
      skillResumeCalls,
    } = buildTestApp();

    expect(
      (
        await app.request("/api/mastra/matrix/sessions/chat-sess/command", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: "review", text: "" }),
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await app.request("/api/mastra/matrix/sessions/chat-sess/skill", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id: "skill-1" }),
        })
      ).status,
    ).toBe(400);

    // Missing session returns 404
    expect(
      (
        await app.request("/api/mastra/matrix/sessions/unknown/command", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: "review" }),
        })
      ).status,
    ).toBe(404);

    // session.command strips leading slash and runs via turn queue
    const cmdRes = await requestJson<{
      accepted: boolean;
      mode: string;
      command: string;
      messageId: string;
    }>("sessions/code-sess/command", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "/review",
        text: "src/app.ts",
        platform: "web",
      }),
    });
    expect(cmdRes.accepted).toBe(true);
    expect(cmdRes.mode).toBe("code");
    expect(cmdRes.command).toBe("review");

    await Bun.sleep(20);
    expect(commandCalls).toHaveLength(1);
    expect(commandCalls[0]!.input.name).toBe("review");
    expect(commandCalls[0]!.input.text).toBe("src/app.ts");
    expect(appendedMessages[0]!.metadata).toMatchObject({
      engine: "opencode",
      executionScope: "persistent",
      turnId: cmdRes.messageId,
      turnIntent: { approvedWorkspaceRoot: realpathSync(workspaceDir) },
    });
    expect(appendedMessages[0]!.content).toBe("/review src/app.ts");

    // session.skill with resume: false activates immediately
    const skillRes = await requestJson<Record<string, unknown>>("sessions/code-sess/skill", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: "skill-1",
        resume: false,
      }),
    });
    expect(skillRes).toEqual({
      activated: true,
      skillId: "skill-1",
      sessionId: "code-sess",
      opencodeSessionId: "ses_remote_1",
    });
    expect(skillActivateCalls).toHaveLength(1);

    // session.skill with resume: true enqueues a resumed turn
    const resumeRes = await requestJson<{
      activated: boolean;
      accepted: boolean;
      messageId: string;
    }>("sessions/code-sess/skill", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: "skill-1",
        resume: true,
        platform: "web",
      }),
    });
    expect(resumeRes.activated).toBe(true);
    expect(resumeRes.accepted).toBe(true);
    expect(resumeRes.messageId).toBeTruthy();

    await Bun.sleep(20);
    expect(skillResumeCalls).toHaveLength(1);
    expect(skillResumeCalls[0]!.input.id).toBe("skill-1");
    expect(skillResumeCalls[0]!.input.resume).toBe(true);
    const skillIntentMessage = appendedMessages.find(
      (msg) =>
        (msg.metadata as Record<string, unknown> | undefined)?.turnId === resumeRes.messageId,
    );
    expect(skillIntentMessage?.metadata).toMatchObject({
      turnIntent: {
        kind: "opencode.skill",
        approvedWorkspaceRoot: realpathSync(workspaceDir),
      },
    });
  });

  test("deduplicates repeated session.command and session.skill submissions by Idempotency-Key", async () => {
    const { app, appendedMessages, commandCalls, skillResumeCalls } = buildTestApp();
    const headers = {
      "Content-Type": "application/json",
      "Idempotency-Key": "cmd-retry-1",
    };
    const commandBody = JSON.stringify({ name: "review", text: "src/app.ts", platform: "web" });
    const first = await app.request("/api/mastra/matrix/sessions/code-sess/command", {
      method: "POST",
      headers,
      body: commandBody,
    });
    expect(first.status).toBe(202);
    const firstJson = (await first.json()) as { messageId: string; deduplicated?: boolean };
    expect(firstJson.deduplicated).toBeUndefined();

    const second = await app.request("/api/mastra/matrix/sessions/code-sess/command", {
      method: "POST",
      headers,
      body: commandBody,
    });
    expect(second.status).toBe(202);
    const secondJson = (await second.json()) as { messageId: string; deduplicated?: boolean };
    expect(secondJson.messageId).toBe(firstJson.messageId);
    expect(secondJson.deduplicated).toBe(true);
    expect(appendedMessages).toHaveLength(1);
    expect(commandCalls).toHaveLength(1);

    const skillHeaders = {
      "Content-Type": "application/json",
      "Idempotency-Key": "skill-retry-1",
    };
    const skillBody = JSON.stringify({ id: "skill-1", resume: true, platform: "web" });
    const firstSkill = await app.request("/api/mastra/matrix/sessions/code-sess/skill", {
      method: "POST",
      headers: skillHeaders,
      body: skillBody,
    });
    expect(firstSkill.status).toBe(202);
    const firstSkillJson = (await firstSkill.json()) as { messageId: string };
    const secondSkill = await app.request("/api/mastra/matrix/sessions/code-sess/skill", {
      method: "POST",
      headers: skillHeaders,
      body: skillBody,
    });
    expect(secondSkill.status).toBe(202);
    const secondSkillJson = (await secondSkill.json()) as {
      messageId: string;
      deduplicated?: boolean;
    };
    expect(secondSkillJson.messageId).toBe(firstSkillJson.messageId);
    expect(secondSkillJson.deduplicated).toBe(true);
    expect(appendedMessages).toHaveLength(2);
    expect(skillResumeCalls).toHaveLength(1);
  });

  test("reuses Idempotency-Key without duplicate approvals and conflicts on changed content or task type", async () => {
    const { app, appendedMessages, approvalCalls, skillResumeCalls } = buildTestApp();
    const commandHeaders = {
      "Content-Type": "application/json",
      "Idempotency-Key": "cmd-stable-key",
    };
    const commandBody = JSON.stringify({ name: "review", text: "src/app.ts", platform: "web" });

    const first = await app.request("/api/mastra/matrix/sessions/code-sess/command", {
      method: "POST",
      headers: commandHeaders,
      body: commandBody,
    });
    expect(first.status).toBe(202);
    const firstJson = (await first.json()) as { messageId: string };
    expect(approvalCalls).toHaveLength(1);

    const retry = await app.request("/api/mastra/matrix/sessions/code-sess/command", {
      method: "POST",
      headers: commandHeaders,
      body: commandBody,
    });
    expect(retry.status).toBe(202);
    const retryJson = (await retry.json()) as { messageId: string; deduplicated?: boolean };
    expect(retryJson).toMatchObject({ messageId: firstJson.messageId, deduplicated: true });
    expect(approvalCalls).toHaveLength(1);
    expect(appendedMessages).toHaveLength(1);

    const changedContent = await app.request("/api/mastra/matrix/sessions/code-sess/command", {
      method: "POST",
      headers: commandHeaders,
      body: JSON.stringify({ name: "review", text: "other.ts", platform: "web" }),
    });
    expect(changedContent.status).toBe(409);
    expect(await changedContent.json()).toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
    expect(approvalCalls).toHaveLength(1);
    expect(appendedMessages).toHaveLength(1);

    const crossTaskType = await app.request("/api/mastra/matrix/sessions/code-sess/skill", {
      method: "POST",
      headers: commandHeaders,
      body: JSON.stringify({ id: "skill-1", resume: true, platform: "web" }),
    });
    expect(crossTaskType.status).toBe(409);
    expect(await crossTaskType.json()).toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
    expect(approvalCalls).toHaveLength(1);
    expect(appendedMessages).toHaveLength(1);
    expect(skillResumeCalls).toHaveLength(0);

    const skillHeaders = {
      "Content-Type": "application/json",
      "Idempotency-Key": "skill-stable-key",
    };
    const skillBody = JSON.stringify({ id: "skill-1", resume: true, platform: "web" });
    const firstSkill = await app.request("/api/mastra/matrix/sessions/code-sess/skill", {
      method: "POST",
      headers: skillHeaders,
      body: skillBody,
    });
    expect(firstSkill.status).toBe(202);
    const firstSkillJson = (await firstSkill.json()) as { messageId: string };
    expect(approvalCalls).toHaveLength(2);
    const retrySkill = await app.request("/api/mastra/matrix/sessions/code-sess/skill", {
      method: "POST",
      headers: skillHeaders,
      body: skillBody,
    });
    expect(retrySkill.status).toBe(202);
    expect(await retrySkill.json()).toMatchObject({
      messageId: firstSkillJson.messageId,
      deduplicated: true,
    });
    expect(approvalCalls).toHaveLength(2);
    expect(appendedMessages).toHaveLength(2);

    const changedSkill = await app.request("/api/mastra/matrix/sessions/code-sess/skill", {
      method: "POST",
      headers: skillHeaders,
      body: JSON.stringify({ id: "skill-2", resume: true, platform: "web" }),
    });
    expect(changedSkill.status).toBe(409);
    expect(await changedSkill.json()).toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
    expect(approvalCalls).toHaveLength(2);
    expect(appendedMessages).toHaveLength(2);
  });

  test("treats omitted and empty list fields as the same idempotent command while changed content conflicts with 409", async () => {
    const { app, appendedMessages, approvalCalls } = buildTestApp();
    const headers = {
      "Content-Type": "application/json",
      "Idempotency-Key": "cmd-empty-lists",
    };
    const first = await app.request("/api/mastra/matrix/sessions/code-sess/command", {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "review",
        text: "src/app.ts",
        platform: "web",
        attachments: [],
        files: [],
        agents: [],
        skills: [],
      }),
    });
    expect(first.status).toBe(202);
    const firstJson = (await first.json()) as { messageId: string };

    const retryOmitted = await app.request("/api/mastra/matrix/sessions/code-sess/command", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "review", text: "src/app.ts", platform: "web" }),
    });
    expect(retryOmitted.status).toBe(202);
    expect(await retryOmitted.json()).toMatchObject({
      messageId: firstJson.messageId,
      deduplicated: true,
    });
    expect(approvalCalls).toHaveLength(1);
    expect(appendedMessages).toHaveLength(1);

    const changedContent = await app.request("/api/mastra/matrix/sessions/code-sess/command", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "review", text: "src/other.ts", platform: "web" }),
    });
    expect(changedContent.status).toBe(409);
    expect(await changedContent.json()).toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
    expect(approvalCalls).toHaveLength(1);
    expect(appendedMessages).toHaveLength(1);
  });

  test("concurrent identical command and skill resume retries share one approval", async () => {
    for (const scenario of [
      {
        path: "sessions/code-sess/command",
        key: "concurrent-cmd",
        body: JSON.stringify({ name: "review", text: "src/app.ts", platform: "web" }),
        alternateBody: JSON.stringify({ name: "review", text: "changed.ts", platform: "web" }),
      },
      {
        path: "sessions/code-sess/skill",
        key: "concurrent-skill",
        body: JSON.stringify({ id: "skill-1", resume: true, platform: "web" }),
        alternateBody: JSON.stringify({ id: "skill-2", resume: true, platform: "web" }),
      },
    ]) {
      const { app, appendedMessages, approvalCalls, releaseApproval } = buildTestApp(undefined, {
        deferApproval: true,
      });
      const headers = {
        "Content-Type": "application/json",
        "Idempotency-Key": scenario.key,
      };

      const firstPromise = app.request(`/api/mastra/matrix/${scenario.path}`, {
        method: "POST",
        headers,
        body: scenario.body,
      });
      for (let i = 0; i < 50 && approvalCalls.length === 0; i += 1) {
        await Bun.sleep(2);
      }
      expect(approvalCalls).toHaveLength(1);

      let secondSettled = false;
      const secondPromise = app
        .request(`/api/mastra/matrix/${scenario.path}`, {
          method: "POST",
          headers,
          body: scenario.body,
        })
        .then((res) => {
          secondSettled = true;
          return res;
        });
      await Bun.sleep(20);
      expect(approvalCalls).toHaveLength(1);
      expect(secondSettled).toBe(false);

      // A concurrent retry with the same key but different content must fail
      // immediately without queuing another approval.
      const conflictPromise = app.request(`/api/mastra/matrix/${scenario.path}`, {
        method: "POST",
        headers,
        body: scenario.alternateBody,
      });
      const conflict = await conflictPromise;
      expect(conflict.status).toBe(409);
      expect(await conflict.json()).toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
      expect(approvalCalls).toHaveLength(1);

      releaseApproval();
      const first = await firstPromise;
      const second = await secondPromise;
      expect(first.status).toBe(202);
      expect(second.status).toBe(202);
      const firstJson = (await first.json()) as { messageId: string };
      const secondJson = (await second.json()) as { messageId: string; deduplicated?: boolean };
      expect(secondJson).toMatchObject({ messageId: firstJson.messageId, deduplicated: true });
      expect(appendedMessages).toHaveLength(1);
      expect(approvalCalls).toHaveLength(1);
    }
  });

  test("stopping during approval immediately cancels it, cleans pending state, and unblocks the session", async () => {
    const { app, appendedMessages, approvalRequests, approvalGate, turns, commandCalls } =
      buildTestApp(undefined, {
        useRealApprovalGate: true,
        queueOptions: { abortGraceMs: 2_000, stopSettlePollMs: 5 },
      });
    const headers = { "Content-Type": "application/json" };
    const body = JSON.stringify({ name: "review", text: "src/app.ts", platform: "web" });

    const firstPromise = app.request("/api/mastra/matrix/sessions/code-sess/command", {
      method: "POST",
      headers,
      body,
    });
    for (let i = 0; i < 100 && approvalRequests.length === 0; i += 1) {
      await Bun.sleep(2);
    }
    expect(approvalRequests).toHaveLength(1);
    expect(approvalGate!.listInMemoryPending()).toHaveLength(1);

    const startedAt = Date.now();
    await expect(turns.abort("code-sess")).resolves.toBe(true);
    expect(Date.now() - startedAt).toBeLessThan(1_000);

    const first = await firstPromise;
    expect(first.status).toBe(409);
    expect(await first.json()).toMatchObject({ code: "SESSION_BUSY" });
    expect(approvalRequests[0]!.status).toBe("denied");
    expect(approvalGate!.listInMemoryPending()).toEqual([]);
    expect(commandCalls).toHaveLength(0);
    expect(appendedMessages).toHaveLength(0);

    // The same session must accept and complete a new task after the stop.
    const secondPromise = app.request("/api/mastra/matrix/sessions/code-sess/command", {
      method: "POST",
      headers,
      body,
    });
    for (let i = 0; i < 100 && approvalRequests.length < 2; i += 1) {
      await Bun.sleep(2);
    }
    expect(approvalRequests).toHaveLength(2);
    await approvalGate!.submitDecision(approvalRequests[1]!.id, "approve_once", "web");
    const second = await secondPromise;
    expect(second.status).toBe(202);
    await Bun.sleep(20);
    expect(commandCalls).toHaveLength(1);
    expect(appendedMessages).toHaveLength(1);
  });

  test("HTTP disconnect cancels a pending OpenCode approval", async () => {
    const { app, appendedMessages, approvalRequests, approvalGate, commandCalls } = buildTestApp(
      undefined,
      { useRealApprovalGate: true },
    );
    const controller = new AbortController();
    const requestPromise = app
      .request("/api/mastra/matrix/sessions/code-sess/command", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "review", text: "src/app.ts", platform: "web" }),
        signal: controller.signal,
      })
      .catch((err: unknown) => err);

    for (let i = 0; i < 100 && approvalRequests.length === 0; i += 1) {
      await Bun.sleep(2);
    }
    expect(approvalRequests).toHaveLength(1);
    expect(approvalGate!.listInMemoryPending()).toHaveLength(1);

    controller.abort();
    const outcome = await requestPromise;
    for (let i = 0; i < 100 && approvalGate!.listInMemoryPending().length > 0; i += 1) {
      await Bun.sleep(2);
    }

    expect(approvalRequests[0]!.status).toBe("denied");
    expect(approvalGate!.listInMemoryPending()).toEqual([]);
    expect(commandCalls).toHaveLength(0);
    expect(appendedMessages).toHaveLength(0);
    if (outcome instanceof Response) {
      expect(outcome.status).not.toBe(202);
    }
  });

  test("OPENCODE_DELEGATION=off does not disable explicit native OpenCode routes", async () => {
    const { requestJson, commandCalls, skillActivateCalls } = buildTestApp({
      OPENCODE_DELEGATION: "off",
    });

    const { commands } = await requestJson<{
      commands: Array<{ name: string; description: string }>;
    }>(`opencode/commands?workspace=${encodeURIComponent(workspaceDir)}`);
    expect(commands).toEqual([{ name: "review", description: "Code review" }]);

    const cmdRes = await requestJson<{ accepted: boolean }>("sessions/code-sess/command", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "/review",
        text: "src/app.ts",
        platform: "web",
      }),
    });
    expect(cmdRes.accepted).toBe(true);
    await Bun.sleep(20);
    expect(commandCalls).toHaveLength(1);

    const skillRes = await requestJson<{ activated: boolean }>("sessions/code-sess/skill", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: "skill-1",
        resume: false,
      }),
    });
    expect(skillRes.activated).toBe(true);
    expect(skillActivateCalls).toHaveLength(1);
  });
});
