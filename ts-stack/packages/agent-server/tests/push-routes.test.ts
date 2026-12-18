import { describe, expect, test } from "bun:test";
import type {
  MatrixPostgresStore,
  PushDevice,
  UpsertPushDeviceInput,
} from "@matrix-agent/core-infra";
import { Hono } from "hono";
import { registerPushRoutes } from "../src/routes/push-routes.ts";

interface RecordedUpsert {
  input: UpsertPushDeviceInput;
}

function createFakeStore() {
  const upserts: RecordedUpsert[] = [];
  const store = {
    async upsertPushDevice(input: UpsertPushDeviceInput): Promise<PushDevice> {
      upserts.push({ input });
      return {
        platform: input.platform,
        deviceToken: input.deviceToken,
        liveActivityToken: input.liveActivityToken ?? null,
        updatedAt: new Date().toISOString(),
      };
    },
  };
  return { store: store as unknown as MatrixPostgresStore, upserts };
}

function createApp() {
  const { store, upserts } = createFakeStore();
  const app = new Hono();
  registerPushRoutes(app, "/api/mastra/matrix", { store });
  return { app, upserts };
}

const VALID_TOKEN = "a".repeat(64);
const VALID_LIVE_TOKEN = "b".repeat(64);

describe("POST /api/mastra/matrix/push/device-token", () => {
  test("registers a device token (lowercased)", async () => {
    const { app, upserts } = createApp();
    const res = await app.request("/api/mastra/matrix/push/device-token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ platform: "ios", deviceToken: VALID_TOKEN.toUpperCase() }),
    });

    expect(res.status).toBe(200);
    const json = (await res.json()) as { registered: boolean; device: PushDevice };
    expect(json.registered).toBe(true);
    expect(json.device.deviceToken).toBe(VALID_TOKEN);
    expect(upserts).toHaveLength(1);
    expect(upserts[0]!.input.liveActivityToken).toBeUndefined();
  });

  test("registers the live-activity token and lowercases it", async () => {
    const { app, upserts } = createApp();
    const res = await app.request("/api/mastra/matrix/push/device-token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        platform: "ios",
        deviceToken: VALID_TOKEN,
        liveActivityToken: VALID_LIVE_TOKEN.toUpperCase(),
      }),
    });

    expect(res.status).toBe(200);
    expect(upserts[0]!.input.liveActivityToken).toBe(VALID_LIVE_TOKEN);
  });

  test("accepts explicit null liveActivityToken (clears a stored token)", async () => {
    const { app, upserts } = createApp();
    const res = await app.request("/api/mastra/matrix/push/device-token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        platform: "ios",
        deviceToken: VALID_TOKEN,
        liveActivityToken: null,
      }),
    });

    expect(res.status).toBe(200);
    expect(upserts[0]!.input.liveActivityToken).toBeNull();
  });

  test("rejects a short (invalid) token with 400", async () => {
    const { app } = createApp();
    const res = await app.request("/api/mastra/matrix/push/device-token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ platform: "ios", deviceToken: "tooshort" }),
    });

    expect(res.status).toBe(400);
    const json = (await res.json()) as { error: string };
    expect(json.error).toContain("Invalid push token registration");
  });

  test("rejects an unknown platform with 400", async () => {
    const { app } = createApp();
    const res = await app.request("/api/mastra/matrix/push/device-token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ platform: "vision-pro", deviceToken: VALID_TOKEN }),
    });

    expect(res.status).toBe(400);
  });

  test("strips unexpected extra properties instead of trusting them", async () => {
    const { app, upserts } = createApp();
    const res = await app.request("/api/mastra/matrix/push/device-token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        platform: "ios",
        deviceToken: VALID_TOKEN,
        evil: "mutation",
      }),
    });

    // Zod object schemas strip unknown keys (mirrors every other route in
    // the server); the contract still documents additionalProperties:false.
    expect(res.status).toBe(200);
    expect(upserts).toHaveLength(1);
    expect(JSON.stringify(upserts[0]!.input)).not.toContain("evil");
  });
});
