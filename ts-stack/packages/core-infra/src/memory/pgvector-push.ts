import type { Pool } from "pg";
import type { ClientPlatform } from "@matrix-agent/shared-types";

export interface PushDevice {
  platform: ClientPlatform;
  /** Lowercase-hex APNs device token (64 chars on modern devices). */
  deviceToken: string;
  /** Lowercase-hex ActivityKit push token for the running Live Activity, if any. */
  liveActivityToken: string | null;
  updatedAt: string;
}

/**
 * Creates the APNs push-device registry table if missing. Callers are
 * expected to cache the result (idempotent DDL, safe to re-run).
 *
 * Rows are keyed by (platform, device_token): the latest registration wins,
 * so a device rotating its APNs token simply re-registers.
 */
const ensuredPushPools = new WeakSet<Pool>();

export async function ensurePushSchema(pool: Pool): Promise<void> {
  if (ensuredPushPools.has(pool)) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS push_devices (
      platform TEXT NOT NULL CHECK (platform IN ('cli', 'web', 'macos', 'ios')),
      device_token TEXT NOT NULL,
      live_activity_token TEXT,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (platform, device_token)
    );
  `);
  ensuredPushPools.add(pool);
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
  pool: Pool,
  input: UpsertPushDeviceInput,
): Promise<PushDevice> {
  await ensurePushSchema(pool);
  const liveActivityProvided = input.liveActivityToken !== undefined;
  const result = await pool.query(
    `
    INSERT INTO push_devices (platform, device_token, live_activity_token, updated_at)
    VALUES ($1, $2, $3, NOW())
    ON CONFLICT (platform, device_token) DO UPDATE
      SET
        live_activity_token = CASE WHEN $4::boolean THEN $3 ELSE push_devices.live_activity_token END,
        updated_at = NOW()
    RETURNING platform, device_token, live_activity_token, updated_at
    `,
    [
      input.platform,
      input.deviceToken,
      input.liveActivityToken ?? null,
      liveActivityProvided,
    ],
  );
  return mapPushDeviceRow(result.rows[0]!);
}

export async function listPushDevices(pool: Pool): Promise<PushDevice[]> {
  await ensurePushSchema(pool);
  const result = await pool.query(
    `SELECT platform, device_token, live_activity_token, updated_at FROM push_devices`,
  );
  return result.rows.map((row) => mapPushDeviceRow(row));
}

export async function deletePushDevice(pool: Pool, deviceToken: string): Promise<void> {
  await ensurePushSchema(pool);
  await pool.query(`DELETE FROM push_devices WHERE device_token = $1`, [deviceToken]);
}

interface PushDeviceRow {
  platform: ClientPlatform;
  device_token: string;
  live_activity_token: string | null;
  updated_at: Date;
}

function mapPushDeviceRow(row: PushDeviceRow): PushDevice {
  return {
    platform: row.platform,
    deviceToken: row.device_token,
    liveActivityToken: row.live_activity_token,
    updatedAt: row.updated_at.toISOString(),
  };
}
