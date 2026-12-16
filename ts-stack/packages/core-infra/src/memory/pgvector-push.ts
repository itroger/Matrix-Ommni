import type { ClientPlatform } from "@matrix-agent/shared-types";
import { eq, sql } from "drizzle-orm";
import type { MatrixDb } from "../db/client.ts";
import { type PushDeviceRow, pushDevices } from "../db/schema.ts";

export interface PushDevice {
  platform: ClientPlatform;
  /** Lowercase-hex APNs device token (64 chars on modern devices). */
  deviceToken: string;
  /** Lowercase-hex ActivityKit push token for the running Live Activity, if any. */
  liveActivityToken: string | null;
  updatedAt: string;
}

function toIsoString(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

/**
 * Creates the APNs push-device registry table if missing. Callers are
 * expected to cache the result (idempotent DDL, safe to re-run).
 *
 * Rows are keyed by (platform, device_token): the latest registration wins,
 * so a device rotating its APNs token simply re-registers.
 */
const ensuredPushDbs = new WeakSet<MatrixDb>();

export async function ensurePushSchema(db: MatrixDb): Promise<void> {
  if (ensuredPushDbs.has(db)) return;
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS push_devices (
      platform TEXT NOT NULL CHECK (platform IN ('cli', 'web', 'macos', 'ios')),
      device_token TEXT NOT NULL,
      live_activity_token TEXT,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (platform, device_token)
    );
  `);
  ensuredPushDbs.add(db);
}

export interface UpsertPushDeviceInput {
  platform: ClientPlatform;
  deviceToken: string;
  /**
   * Null explicitly clears a previously registered live-activity token
   * (e.g. the activity ended). Omit to keep the stored value untouched.
   */
  liveActivityToken?: string | null;
}

export async function upsertPushDevice(
  db: MatrixDb,
  input: UpsertPushDeviceInput,
): Promise<PushDevice> {
  await ensurePushSchema(db);
  const liveActivityProvided = input.liveActivityToken !== undefined;
  const [row] = await db
    .insert(pushDevices)
    .values({
      platform: input.platform,
      deviceToken: input.deviceToken,
      liveActivityToken: input.liveActivityToken ?? null,
      updatedAt: sql`NOW()`,
    })
    .onConflictDoUpdate({
      target: [pushDevices.platform, pushDevices.deviceToken],
      set: {
        ...(liveActivityProvided ? { liveActivityToken: input.liveActivityToken ?? null } : {}),
        updatedAt: sql`NOW()`,
      },
    })
    .returning();
  return mapPushDeviceRow(row!);
}

export async function listPushDevices(db: MatrixDb): Promise<PushDevice[]> {
  await ensurePushSchema(db);
  const rows = await db.select().from(pushDevices);
  return rows.map((row) => mapPushDeviceRow(row));
}

export async function deletePushDevice(db: MatrixDb, deviceToken: string): Promise<void> {
  await ensurePushSchema(db);
  await db.delete(pushDevices).where(eq(pushDevices.deviceToken, deviceToken));
}

function mapPushDeviceRow(row: PushDeviceRow): PushDevice {
  return {
    platform: row.platform,
    deviceToken: row.deviceToken,
    liveActivityToken: row.liveActivityToken ?? null,
    updatedAt: toIsoString(row.updatedAt),
  };
}
