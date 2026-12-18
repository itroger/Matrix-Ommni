import { describe, expect, test } from "bun:test";
import type { MatrixPostgresStore } from "@matrix-agent/core-infra";
import type { ApprovalRequest, ApprovalStatus } from "@matrix-agent/shared-types";
import { ApprovalGate } from "../src/approval/gate.ts";
import { SSEEventBus } from "../src/bus/sse-bus.ts";

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function createFakeStore() {
  const requests: ApprovalRequest[] = [];
  const resolveCalls: Array<{ id: string; status: ApprovalStatus; reason?: string | null }> = [];

  const store = {
    createApprovalRequest: async (input: {
      sessionId: string;
      engine: "mastra" | "opencode";
      toolName: string;
      riskLevel: "low" | "medium" | "high" | "critical";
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
      requests.push(request);
      return request;
    },
    resolveApprovalRequest: async (input: {
      id: string;
      status: Exclude<ApprovalStatus, "pending">;
      reason?: string | null;
    }) => {
      resolveCalls.push(input);
      const request = requests.find((item) => item.id === input.id);
      // Mirrors the SQL `WHERE status = 'pending'` guard.
      if (!request || request.status !== "pending") return null;
      request.status = input.status;
      request.reason = input.reason ?? null;
      request.decidedAt = new Date().toISOString();
      return { ...request };
    },
  };

  return { store, requests, resolveCalls };
}

const SESSION_ID = "11111111-1111-4111-8111-111111111111";

describe("ApprovalGate abort handling", () => {
  test("resolves pending approvals as denied when the turn signal aborts", async () => {
    const { store, requests, resolveCalls } = createFakeStore();
    const bus = new SSEEventBus();
    const resolvedEvents: string[] = [];
    bus.subscribe(SESSION_ID, (event) => {
      if (event.type === "approval.resolved") resolvedEvents.push(event.payload.request.status);
    });

    const gate = new ApprovalGate(store as unknown as MatrixPostgresStore, bus);
    const controller = new AbortController();

    const pending = gate.requireApproval({
      sessionId: SESSION_ID,
      engine: "opencode",
      toolName: "bash",
      riskLevel: "high",
      summary: "rm -rf build",
      payload: { command: "rm -rf build" },
      signal: controller.signal,
    });
    await tick();
    expect(requests.length).toBe(1);

    controller.abort();
    const outcome = await pending;

    expect(outcome.approved).toBe(false);
    expect(outcome.request?.status).toBe("denied");
    expect(resolveCalls).toEqual([
      {
        id: requests[0]!.id,
        status: "denied",
        reason: "Turn aborted by user",
      },
    ]);
    expect(resolvedEvents).toEqual(["denied"]);
    expect(gate.listInMemoryPending()).toEqual([]);
  });

  test("does not create an approval request for an already-aborted signal", async () => {
    const { store, requests } = createFakeStore();
    const gate = new ApprovalGate(store as unknown as MatrixPostgresStore, new SSEEventBus());
    const controller = new AbortController();
    controller.abort();

    const outcome = await gate.requireApproval({
      sessionId: SESSION_ID,
      engine: "mastra",
      toolName: "apple.notes.create",
      riskLevel: "medium",
      summary: "Create note",
      payload: {},
      signal: controller.signal,
    });

    expect(outcome.approved).toBe(false);
    expect(requests).toEqual([]);
  });

  test("approve_session grants a per-session allowlist and forgetSession clears it", async () => {
    const { store, requests } = createFakeStore();
    const gate = new ApprovalGate(store as unknown as MatrixPostgresStore, new SSEEventBus());

    const pending = gate.requireApproval({
      sessionId: SESSION_ID,
      engine: "opencode",
      toolName: "write_file",
      riskLevel: "medium",
      summary: "Write file",
      payload: {},
    });
    await tick();
    expect(requests.length).toBe(1);

    const decision = await gate.submitDecision(requests[0]!.id, "approve_session", "web");
    expect(decision?.status).toBe("approved");
    await expect(pending).resolves.toMatchObject({ approved: true });

    // Same session + tool no longer asks.
    await expect(
      gate.requireApproval({
        sessionId: SESSION_ID,
        engine: "opencode",
        toolName: "write_file",
        riskLevel: "medium",
        summary: "Write again",
        payload: {},
      }),
    ).resolves.toMatchObject({ approved: true });
    expect(requests.length).toBe(1);

    gate.forgetSession(SESSION_ID);

    const next = gate.requireApproval({
      sessionId: SESSION_ID,
      engine: "opencode",
      toolName: "write_file",
      riskLevel: "medium",
      summary: "Write after delete",
      payload: {},
    });
    await tick();
    expect(requests.length).toBe(2);
    await gate.submitDecision(requests[1]!.id, "deny", "web");
    await expect(next).resolves.toMatchObject({ approved: false });
  });

  test("a decision arriving after timeout/abort cannot flip the waiter to approved", async () => {
    const { store, requests } = createFakeStore();
    const gate = new ApprovalGate(store as unknown as MatrixPostgresStore, new SSEEventBus());

    const pending = gate.requireApproval({
      sessionId: SESSION_ID,
      engine: "opencode",
      toolName: "bash",
      riskLevel: "high",
      summary: "pending",
      payload: {},
    });
    await tick();

    // Simulate the timeout/abort path winning the race in the database.
    await store.resolveApprovalRequest({
      id: requests[0]!.id,
      status: "expired",
      reason: "timed out",
    });

    const late = await gate.submitDecision(requests[0]!.id, "approve_once", "cli");
    expect(late).toBeNull();
    await expect(pending).resolves.toMatchObject({ approved: false });
  });

  test("pending approvals time out as expired and reject late client decisions", async () => {
    const { store, requests, resolveCalls } = createFakeStore();
    const gate = new ApprovalGate(store as unknown as MatrixPostgresStore, new SSEEventBus());

    const pending = gate.requireApproval({
      sessionId: SESSION_ID,
      engine: "opencode",
      toolName: "project_edit",
      riskLevel: "high",
      summary: "edit file",
      payload: { path: "a.ts" },
      timeoutMs: 10,
    });
    await tick();
    expect(requests).toHaveLength(1);
    const outcome = await pending;
    expect(outcome.approved).toBe(false);
    expect(resolveCalls).toEqual([
      {
        id: requests[0]!.id,
        status: "expired",
        reason: "Approval request timed out",
      },
    ]);
    expect(gate.listInMemoryPending()).toEqual([]);

    const late = await gate.submitDecision(requests[0]!.id, "approve_once", "cli");
    expect(late).toBeNull();
  });

  test("already-aborted signals never auto-approve even low-risk actions or session grants", async () => {
    const { store, requests } = createFakeStore();
    const gate = new ApprovalGate(store as unknown as MatrixPostgresStore, new SSEEventBus());
    const controller = new AbortController();
    controller.abort(new Error("cancelled"));

    await expect(
      gate.requireApproval({
        sessionId: SESSION_ID,
        engine: "mastra",
        toolName: "read_file",
        riskLevel: "low",
        summary: "read",
        payload: {},
        signal: controller.signal,
      }),
    ).resolves.toEqual({ approved: false });

    const pending = gate.requireApproval({
      sessionId: SESSION_ID,
      engine: "opencode",
      toolName: "write_file",
      riskLevel: "high",
      summary: "write",
      payload: {},
      scope: "path",
    });
    await tick();
    await gate.submitDecision(requests[0]!.id, "approve_session", "web");
    await expect(pending).resolves.toMatchObject({ approved: true });

    await expect(
      gate.requireApproval({
        sessionId: SESSION_ID,
        engine: "opencode",
        toolName: "write_file",
        riskLevel: "high",
        summary: "write again",
        payload: {},
        scope: "path",
        signal: controller.signal,
      }),
    ).resolves.toEqual({ approved: false });
  });

  test("approve_session is pinned to the resource scope, not the bare action", async () => {
    const { store, requests } = createFakeStore();
    const gate = new ApprovalGate(store as unknown as MatrixPostgresStore, new SSEEventBus());

    const pending = gate.requireApproval({
      sessionId: SESSION_ID,
      engine: "opencode",
      toolName: "shell",
      riskLevel: "high",
      summary: "git status",
      payload: {},
      scope: "git status",
    });
    await tick();
    await gate.submitDecision(requests[0]!.id, "approve_session", "web");
    await expect(pending).resolves.toMatchObject({ approved: true });

    // The exact approved scope is allowlisted for the session…
    await expect(
      gate.requireApproval({
        sessionId: SESSION_ID,
        engine: "opencode",
        toolName: "shell",
        riskLevel: "high",
        summary: "git status again",
        payload: {},
        scope: "git status",
      }),
    ).resolves.toMatchObject({ approved: true });
    expect(requests.length).toBe(1);

    // …but any other command must still ask.
    const other = gate.requireApproval({
      sessionId: SESSION_ID,
      engine: "opencode",
      toolName: "shell",
      riskLevel: "high",
      summary: "rm -rf build",
      payload: {},
      scope: "rm -rf build",
    });
    await tick();
    expect(requests.length).toBe(2);
    await gate.submitDecision(requests[1]!.id, "deny", "web");
    await expect(other).resolves.toMatchObject({ approved: false });
  });
});
