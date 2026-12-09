import { createSign } from "node:crypto";
import { readFileSync } from "node:fs";
import type { ClientHttp2Session } from "node:http2";
import { connect as connectHttp2 } from "node:http2";
import type { CoreConfig, PushDevice } from "@matrix-agent/core-infra";
import type { ApprovalRequest } from "@matrix-agent/shared-types";

// Matches the iOS app's UNNotificationCategory identifier
// (ApprovalNotificationManager.categoryIdentifier).
const APPROVAL_CATEGORY = "MATRIX_TOOL_APPROVAL";
/** Same horizon the ApprovalGate uses before a request expires. */
const APPROVAL_TIMEOUT_SECONDS = 5 * 60;

export interface ApnsSendInput {
  host: string;
  path: string;
  headers: Record<string, string>;
  body: string;
}

export interface ApnsSendResult {
  status: number;
  body: string;
}

export interface ApnsTransport {
  send(input: ApnsSendInput): Promise<ApnsSendResult>;
}

export interface ApnsPushServiceOptions {
  /** Resolves the registered push devices; defaults to the store-backed list. */
  devices?: () => Promise<PushDevice[]>;
  /** Injectable for tests; defaults to the HTTP/2 APNs transport. */
  transport?: ApnsTransport;
  now?: () => number;
  /** Injectable for tests; defaults to reading `OMNI_APNS_KEY_PATH`. */
  loadPrivateKey?: () => string;
}

// ---------------------------------------------------------------------------
// Provider token (ES256 JWT signed with the .p8 private key)
// ---------------------------------------------------------------------------

function base64Url(input: Buffer | string): string {
  return Buffer.from(input).toString("base64url");
}

/**
 * Converts a DER-encoded ECDSA signature (SEQUENCE { r INTEGER, s INTEGER })
 * into the IEEE P1363 `r || s` form JOSE / APNs require (64 bytes for P-256).
 */
function derSignatureToP1363(der: Buffer): Buffer {
  // SEQUENCE (2 bytes header: 0x30 + length)
  if (der[0] !== 0x30) throw new Error("Unexpected DER signature format");
  let offset = 2;
  const readInteger = (): Buffer => {
    if (der[offset] !== 0x02) throw new Error("Unexpected DER signature format");
    const length = der[offset + 1]!;
    offset += 2;
    let value = der.subarray(offset, offset + length);
    offset += length;
    // DER integers are signed: leading 0x00 padding byte must be stripped.
    if (value[0] === 0) value = value.subarray(1);
    // P-256 coordinates are exactly 32 bytes; left-pad shorter values.
    return Buffer.concat([Buffer.alloc(32 - value.length), value]);
  };
  const r = readInteger();
  const s = readInteger();
  return Buffer.concat([r, s]);
}

/**
 * Builds the short-lived APNs provider JWT (`alg: ES256`).
 *
 * Apple requires the signature in IEEE P1363 `r || s` form; node:crypto
 * emits DER, so the signature is converted (`dsaEncoding: "ieee-p488"`
 * is unavailable under Bun's node:crypto shim).
 */
export function createProviderToken(input: {
  keyId: string;
  teamId: string;
  privateKeyPem: string;
  issuedAt: number;
}): string {
  const header = base64Url(JSON.stringify({ alg: "ES256", kid: input.keyId }));
  const payload = base64Url(JSON.stringify({ iss: input.teamId, iat: input.issuedAt }));

  const signer = createSign("SHA256");
  signer.update(`${header}.${payload}`);
  const signature = derSignatureToP1363(signer.sign(input.privateKeyPem));

  return `${header}.${payload}.${signature.toString("base64url")}`;
}

// ---------------------------------------------------------------------------
// HTTP/2 transport
// ---------------------------------------------------------------------------

class Http2ApnsTransport implements ApnsTransport {
  private sessions = new Map<string, ClientHttp2Session>();

  private sessionFor(host: string): ClientHttp2Session {
    const existing = this.sessions.get(host);
    if (existing && !existing.destroyed && !existing.closed) return existing;

    const session = connectHttp2(`https://${host}`);
    session.on("error", () => {
      this.sessions.delete(host);
    });
    session.on("close", () => {
      if (this.sessions.get(host) === session) this.sessions.delete(host);
    });
    this.sessions.set(host, session);
    return session;
  }

  send(input: ApnsSendInput): Promise<ApnsSendResult> {
    return new Promise((resolve, reject) => {
      const session = this.sessionFor(input.host);
      const stream = session.request({
        ":method": "POST",
        ":path": input.path,
        ...input.headers,
      });
      stream.setEncoding("utf8");

      let settled = false;
      let status = 0;
      let body = "";

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          stream.close();
        } catch {
          // Stream may already be closed.
        }
        reject(new Error(`APNs request timed out after 15000ms (${input.host})`));
      }, 15_000);

      const finish = (err: Error | null, result?: ApnsSendResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) {
          reject(err);
        } else {
          resolve(result!);
        }
      };

      stream.on("data", (chunk: string) => {
        body += chunk;
      });
      stream.on("response", (headers) => {
        status = Number(headers[":status"] ?? 0);
      });
      stream.on("end", () => finish(null, { status, body }));
      stream.on("error", (err) => finish(err instanceof Error ? err : new Error(String(err))));
      stream.on("close", () => {
        if (!settled) {
          finish(new Error("APNs HTTP/2 stream closed before completing"));
        }
      });
      stream.end(input.body);
    });
  }
}

// ---------------------------------------------------------------------------
// Approval push service
// ---------------------------------------------------------------------------

function riskBadge(risk: ApprovalRequest["riskLevel"]): string {
  return `风险等级: ${risk.toUpperCase()}`;
}

function resolutionLabel(request: ApprovalRequest): string {
  switch (request.status) {
    case "approved":
      return request.decidedByPlatform
        ? `已由 ${request.decidedByPlatform} 客户端批准`
        : "已批准";
    case "denied":
      return request.decidedByPlatform
        ? `已由 ${request.decidedByPlatform} 客户端拒绝`
        : "已拒绝";
    case "expired":
      return "已超时失效";
    default:
      return "已处理";
  }
}

/**
 * Delivers approval events over APNs to every registered device while the
 * iOS app is suspended (its SSE stream only lives in the foreground).
 *
 * - `approval.requested` → time-sensitive alert with the actionable
 *   `MATRIX_TOOL_APPROVAL` category (lock-screen 允许一次 / 信任 / 拒绝).
 * - `approval.resolved` → a collapsing replacement banner (同一
 *   `apns-collapse-id` 顶替原横幅) plus a terminating live-activity push so
 *   the Dynamic Island reflects the resolution immediately.
 *
 * Disabled (no-op) unless `OMNI_APNS_KEY_PATH / KEY_ID / TEAM_ID / TOPIC`
 * are all configured. Failures are logged and swallowed — push delivery is
 * best-effort; the SSE bus remains the authoritative channel.
 */
export class ApnsPushService {
  private readonly transport: ApnsTransport;
  private readonly devicesProvider: () => Promise<PushDevice[]>;
  private readonly now: () => number;
  private readonly keyId: string;
  private readonly teamId: string;
  private readonly topic: string;
  private readonly host: string;
  private readonly keyPath: string;
  private readonly loadPrivateKey: () => string;

  private cachedToken: { token: string; issuedAt: number } | null = null;

  constructor(config: CoreConfig, options: ApnsPushServiceOptions = {}) {
    this.transport = options.transport ?? new Http2ApnsTransport();
    this.devicesProvider = options.devices ?? (() => Promise.resolve([]));
    this.now = options.now ?? (() => Math.floor(Date.now() / 1000));
    this.keyId = config.OMNI_APNS_KEY_ID?.trim() ?? "";
    this.teamId = config.OMNI_APNS_TEAM_ID?.trim() ?? "";
    this.topic = config.OMNI_APNS_TOPIC?.trim() ?? "";
    this.keyPath = config.OMNI_APNS_KEY_PATH?.trim() ?? "";
    this.loadPrivateKey =
      options.loadPrivateKey ?? (() => readFileSync(this.keyPath, "utf8"));
    this.host =
      config.OMNI_APNS_ENVIRONMENT === "production"
        ? "api.push.apple.com"
        : "api.sandbox.push.apple.com";
  }

  get enabled(): boolean {
    return (
      this.keyPath.length > 0 &&
      this.keyId.length > 0 &&
      this.teamId.length > 0 &&
      this.topic.length > 0
    );
  }

  /** Time-sensitive alert mirroring the iOS local notification layout. */
  async notifyApprovalRequested(request: ApprovalRequest): Promise<void> {
    if (!this.enabled) return;

    const payload = {
      aps: {
        alert: {
          title: "Matrix Agent 需要审批",
          subtitle: `${request.toolName} · ${riskBadge(request.riskLevel)}`,
          body: request.summary,
        },
        sound: "default",
        category: APPROVAL_CATEGORY,
        "interruption-level": "time-sensitive",
      },
      approvalId: request.id,
      matrixEvent: "approval.requested",
    };

    await Promise.all([
      this.pushToAllDevices(request.id, payload, { pushType: "alert", priority: 10 }),
      this.pushLiveActivityUpdate(request, {
        statusLabel: `等待审批：${request.toolName}`,
        activeTool: request.toolName,
        requiresApproval: true,
        mode: "Matrix",
      }),
    ]);
  }

  /**
   * Collapsing replacement banner (the resolved push shares the original
   * `apns-collapse-id`, so it replaces the pending banner instead of stacking)
   * plus a terminating live-activity push for the Dynamic Island.
   */
  async notifyApprovalResolved(request: ApprovalRequest): Promise<void> {
    if (!this.enabled) return;

    const payload = {
      aps: {
        alert: {
          title: "审批已处理",
          subtitle: `${request.toolName} · ${resolutionLabel(request)}`,
          body: "如非本人操作，请立即检查会话。",
        },
        category: APPROVAL_CATEGORY,
      },
      approvalId: request.id,
      matrixEvent: "approval.resolved",
    };

    await Promise.all([
      this.pushToAllDevices(request.id, payload, {
        pushType: "alert",
        priority: 5,
      }),
      this.pushLiveActivityEnd(request),
    ]);
  }

  // MARK: - Delivery internals

  private async pushToAllDevices(
    approvalId: string,
    payload: Record<string, unknown>,
    opts: { pushType: "alert"; priority: number; collapse?: boolean },
  ): Promise<void> {
    let devices: PushDevice[] = [];
    try {
      devices = await this.devicesProvider();
    } catch (err) {
      console.warn(`[Matrix Agent] push: device lookup failed: ${String(err)}`);
      return;
    }

    const body = JSON.stringify(payload);
    await Promise.all(
      devices.map(async (device) => {
        try {
          const headers: Record<string, string> = {
            authorization: `bearer ${this.providerToken()}`,
            "apns-topic": this.topic,
            "apns-push-type": opts.pushType,
            "apns-priority": String(opts.priority),
            "content-type": "application/json",
          };
          if (opts.collapse !== false) {
            headers["apns-collapse-id"] = `approval-${approvalId}`;
            headers["apns-expiration"] = String(
              this.now() + APPROVAL_TIMEOUT_SECONDS * 2,
            );
          }
          const result = await this.transport.send({
            host: this.host,
            path: `/3/device/${device.deviceToken}`,
            headers,
            body,
          });
          if (result.status !== 200) {
            console.warn(
              `[Matrix Agent] push: APNs rejected approval ${approvalId} for device ${device.platform}: HTTP ${result.status} ${result.body.slice(0, 200)}`,
            );
          }
        } catch (err) {
          console.warn(
            `[Matrix Agent] push: delivery failed for approval ${approvalId}: ${String(err)}`,
          );
        }
      }),
    );
  }

  /**
   * Live-activity `event: update` push — keeps the lock-screen / Dynamic
   * Island activity current while the app is suspended.
   */
  private async pushLiveActivityUpdate(
    request: ApprovalRequest,
    contentState: Record<string, unknown>,
  ): Promise<void> {
    await this.pushLiveActivity(request, {
      event: "update",
      "content-state": contentState,
    });
  }

  private async pushLiveActivityEnd(request: ApprovalRequest): Promise<void> {
    await this.pushLiveActivity(request, {
      event: "end",
      "content-state": {
        statusLabel: "已处理",
        activeTool: null,
        requiresApproval: false,
        mode: "Matrix",
      },
      "dismissal-date": Math.floor(Date.parse(request.decidedAt ?? new Date().toISOString()) / 1000),
    });
  }

  private async pushLiveActivity(
    request: ApprovalRequest,
    eventBody: Record<string, unknown>,
  ): Promise<void> {
    let devices: PushDevice[] = [];
    try {
      devices = (await this.devicesProvider()).filter(
        (device) => device.liveActivityToken !== null,
      );
    } catch (err) {
      console.warn(`[Matrix Agent] push: device lookup failed: ${String(err)}`);
      return;
    }

    const body = JSON.stringify({
      aps: { timestamp: this.now(), ...eventBody },
      approvalId: request.id,
    });

    const liveActivityTopic = this.topic.endsWith(".push-type.liveactivity")
      ? this.topic
      : `${this.topic}.push-type.liveactivity`;

    await Promise.all(
      devices.map(async (device) => {
        try {
          const result = await this.transport.send({
            host: this.host,
            path: `/3/device/${device.liveActivityToken}`,
            headers: {
              authorization: `bearer ${this.providerToken()}`,
              "apns-topic": liveActivityTopic,
              "apns-push-type": "liveactivity",
              "apns-priority": "10",
              "content-type": "application/json",
            },
            body,
          });
          if (result.status !== 200) {
            // 410 = activity no longer live; harmless.
            if (result.status !== 410) {
              console.warn(
                `[Matrix Agent] push: live-activity update rejected: HTTP ${result.status} ${result.body.slice(0, 200)}`,
              );
            }
          }
        } catch (err) {
          console.warn(
            `[Matrix Agent] push: live-activity delivery failed for approval ${request.id}: ${String(err)}`,
          );
        }
      }),
    );
  }

  private providerToken(): string {
    // Apple allows provider tokens up to 1h; refresh at 45min.
    if (this.cachedToken && this.now() - this.cachedToken.issuedAt < 45 * 60) {
      return this.cachedToken.token;
    }
    const issuedAt = this.now();
    const token = createProviderToken({
      keyId: this.keyId,
      teamId: this.teamId,
      privateKeyPem: this.loadPrivateKey(),
      issuedAt,
    });
    this.cachedToken = { token, issuedAt };
    return token;
  }
}
