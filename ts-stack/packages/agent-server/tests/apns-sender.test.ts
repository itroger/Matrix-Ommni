import { describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import type { CoreConfig, PushDevice } from "@matrix-agent/core-infra";
import type { ApprovalRequest } from "@matrix-agent/shared-types";
import {
  ApnsPushService,
  type ApnsSendInput,
  type ApnsTransport,
  createProviderToken,
} from "../src/push/apns-sender.ts";

const DEVICE_TOKEN = "a".repeat(64);
const LIVE_TOKEN = "b".repeat(64);

// Generated once per run; injected via `loadPrivateKey` so no real .p8
// file (or network) is ever touched by the test suite.
const { privateKey: testKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const testKeyPem = testKey.export({ type: "sec1", format: "pem" }) as string;

function makeConfig(overrides: Partial<CoreConfig> = {}): CoreConfig {
  return {
    OMNI_APNS_KEY_PATH: "/tmp/AuthKey_TEST.p8",
    OMNI_APNS_KEY_ID: "KEYID123",
    OMNI_APNS_TEAM_ID: "TEAMID456",
    OMNI_APNS_TOPIC: "com.matrixagent.ios",
    OMNI_APNS_ENVIRONMENT: "sandbox",
    ...overrides,
  } as CoreConfig;
}

function makeDevices(): PushDevice[] {
  return [
    {
      platform: "ios",
      deviceToken: DEVICE_TOKEN,
      liveActivityToken: LIVE_TOKEN,
      updatedAt: new Date().toISOString(),
    },
  ];
}

function makeService(
  opts: {
    devices?: () => Promise<PushDevice[]>;
    sends?: ApnsSendInput[];
    config?: Partial<CoreConfig>;
  } = {},
) {
  const sends: ApnsSendInput[] = [];
  const devices = opts.devices ?? makeDevices;
  return {
    sends,
    service: new ApnsPushService(makeConfig(opts.config), {
      devices,
      transport: {
        async send(input) {
          sends.push(input);
          return { status: 200, body: "" };
        },
      },
      loadPrivateKey: () => testKeyPem,
    }),
  };
}

function makeApproval(partial: Partial<ApprovalRequest> = {}): ApprovalRequest {
  return {
    id: "00000000-0000-4000-8000-000000000001",
    sessionId: "00000000-0000-4000-8000-000000000002",
    engine: "opencode",
    toolName: "shell",
    riskLevel: "high",
    summary: "rm -rf /tmp/build-cache",
    payload: {},
    status: "pending",
    decidedByPlatform: null,
    reason: null,
    expiresAt: new Date().toISOString(),
    createdAt: new Date().toISOString(),
    decidedAt: null,
    ...partial,
  } as ApprovalRequest;
}

function fakeTransport(sends: ApnsSendInput[]) {
  const transport: ApnsTransport = {
    async send(input) {
      sends.push(input);
      return { status: 200, body: "" };
    },
  };
  return transport;
}

describe("createProviderToken", () => {
  test("produces a decodable ES256 JWT with a raw 64-byte signature", async () => {
    const token = await createProviderToken({
      keyId: "KEYID123",
      teamId: "TEAMID456",
      privateKeyPem: testKeyPem,
      issuedAt: 1_700_000_000,
    });

    const [header, payload, signature] = token.split(".");
    expect(Buffer.from(header, "base64url").toString()).toBe(
      JSON.stringify({ alg: "ES256", kid: "KEYID123" }),
    );
    expect(JSON.parse(Buffer.from(payload, "base64url").toString())).toEqual({
      iss: "TEAMID456",
      iat: 1_700_000_000,
    });
    // P1363 r||s form: exactly 64 bytes for P-256.
    expect(Buffer.from(signature, "base64url")).toHaveLength(64);
  });
});

describe("ApnsPushService", () => {
  test("is disabled unless all OMNI_APNS_* values are configured", () => {
    expect(new ApnsPushService(makeConfig()).enabled).toBe(true);
    expect(new ApnsPushService(makeConfig({ OMNI_APNS_TOPIC: undefined as never })).enabled).toBe(
      false,
    );
    expect(new ApnsPushService(makeConfig({ OMNI_APNS_KEY_PATH: "" })).enabled).toBe(false);
  });

  test("notifyApprovalRequested sends an actionable alert + a live-activity update", async () => {
    const { service, sends } = makeService();

    await service.notifyApprovalRequested(makeApproval());

    const alert = sends.find((s) => s.headers["apns-push-type"] === "alert");
    expect(alert).toBeDefined();
    expect(alert!.path).toBe(`/3/device/${DEVICE_TOKEN}`);
    expect(alert!.headers["apns-collapse-id"]).toContain("approval-");
    expect(alert!.headers["apns-topic"]).toBe("com.matrixagent.ios");
    expect(alert!.headers.authorization).toMatch(/^bearer /);

    const alertBody = JSON.parse(alert!.body) as {
      aps: {
        alert: { title: string; body: string };
        category: string;
        "interruption-level": string;
      };
      approvalId: string;
      matrixEvent: string;
    };
    expect(alertBody.aps.category).toBe("MATRIX_TOOL_APPROVAL");
    expect(alertBody.aps["interruption-level"]).toBe("time-sensitive");
    expect(alertBody.approvalId).toBe("00000000-0000-4000-8000-000000000001");
    expect(alertBody.matrixEvent).toBe("approval.requested");
    expect(alertBody.aps.alert.body).toBe("rm -rf /tmp/build-cache");

    const live = sends.find((s) => s.headers["apns-push-type"] === "liveactivity");
    expect(live).toBeDefined();
    expect(live!.path).toBe(`/3/device/${LIVE_TOKEN}`);
    expect(live!.headers["apns-topic"]).toBe("com.matrixagent.ios.push-type.liveactivity");
    const liveBody = JSON.parse(live!.body) as {
      aps: { event: string; "content-state": Record<string, unknown> };
    };
    expect(liveBody.aps.event).toBe("update");
    expect(liveBody.aps["content-state"].requiresApproval).toBe(true);
    expect(liveBody.aps["content-state"].activeTool).toBe("shell");
  });

  test("notifyApprovalResolved replaces the banner (same collapse-id) and ends the activity", async () => {
    const { service, sends } = makeService();

    await service.notifyApprovalRequested(makeApproval());
    const requestedAlert = sends.find((s) => s.headers["apns-push-type"] === "alert")!;
    await service.notifyApprovalResolved(
      makeApproval({
        status: "approved",
        decidedByPlatform: "web",
        decidedAt: new Date().toISOString(),
      }),
    );

    const resolvedAlert = sends.filter((s) => s.headers["apns-push-type"] === "alert").at(-1)!;
    expect(resolvedAlert.headers["apns-collapse-id"]).toBe(
      requestedAlert.headers["apns-collapse-id"],
    );
    expect(resolvedAlert.headers["apns-priority"]).toBe("5");

    const resolvedBody = JSON.parse(resolvedAlert.body) as {
      aps: { alert: { subtitle: string } };
      matrixEvent: string;
    };
    expect(resolvedBody.aps.alert.subtitle).toContain("web");
    expect(resolvedBody.matrixEvent).toBe("approval.resolved");

    const end = sends.filter((s) => s.headers["apns-push-type"] === "liveactivity").at(-1)!;
    const endBody = JSON.parse(end.body) as {
      aps: { event: string; "content-state": { requiresApproval: boolean } };
    };
    expect(endBody.aps.event).toBe("end");
    expect(endBody.aps["content-state"].requiresApproval).toBe(false);
  });

  test("is a no-op when disabled (no transport calls)", async () => {
    const sends: ApnsSendInput[] = [];
    const service = new ApnsPushService(makeConfig({ OMNI_APNS_KEY_ID: "" }), {
      devices: makeDevices,
      transport: fakeTransport(sends),
    });

    await service.notifyApprovalRequested(makeApproval());
    await service.notifyApprovalResolved(makeApproval({ status: "denied" }));
    expect(sends).toHaveLength(0);
  });

  test("swallows device-provider failures instead of throwing", async () => {
    const { service, sends } = makeService({
      devices: () => Promise.reject(new Error("db down")),
    });

    await service.notifyApprovalRequested(makeApproval());
    expect(sends).toHaveLength(0);
  });
});
