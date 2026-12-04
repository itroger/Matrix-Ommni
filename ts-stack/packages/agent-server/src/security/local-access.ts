import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const PLACEHOLDER_AUTH_TOKEN = "change-me-in-tailscale-or-local";

export const AUTH_TOKEN_FILE = join(
  homedir(),
  "Library",
  "Logs",
  "matrix-agent",
  "auth-token",
);

export const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "::1"]);
export const WILDCARD_BIND_HOSTS = new Set(["0.0.0.0", "::", "[::]", ""]);

/**
 * Extracts the hostname from a `Host` header, dropping the port and IPv6
 * brackets (`localhost:3001` → `localhost`, `[::1]:3000` → `::1`).
 */
export function normalizeHostHeader(hostHeader: string | undefined): string | null {
  const raw = hostHeader?.trim().toLowerCase();
  if (!raw) return null;

  if (raw.startsWith("[")) {
    const end = raw.indexOf("]");
    return end === -1 ? null : raw.slice(1, end);
  }

  const firstColon = raw.indexOf(":");
  const lastColon = raw.lastIndexOf(":");
  // Bare IPv6 literal (not valid in Host, but be defensive).
  if (firstColon !== -1 && firstColon !== lastColon) return raw;
  return firstColon === -1 ? raw : raw.slice(0, firstColon);
}

/** Hostnames accepted for local API traffic. */
export function buildAllowedHostnames(configuredHost: string): Set<string> {
  const allowed = new Set(LOOPBACK_HOSTNAMES);
  const bindHost = configuredHost.trim().toLowerCase();
  const hostname = normalizeHostHeader(configuredHost);
  if (hostname && !WILDCARD_BIND_HOSTS.has(bindHost)) {
    allowed.add(hostname);
  }
  return allowed;
}

export interface LocalAuthResolution {
  token: string;
  persisted: boolean;
  source: "env" | "file" | "generated";
}

/**
 * Resolves the bearer token used by the local API:
 * 1. a real (non-placeholder) `OMNI_AUTH_TOKEN`;
 * 2. an existing `auth-token` file from a previous start;
 * 3. a freshly generated 32-byte token persisted with mode 0600.
 *
 * Persisting the generated token keeps clients working across restarts while
 * still requiring a secret for local API/SSE access.
 */
export function resolveLocalAuthToken(configuredToken: string): LocalAuthResolution {
  const trimmed = configuredToken.trim();
  if (trimmed && trimmed !== PLACEHOLDER_AUTH_TOKEN) {
    return { token: trimmed, persisted: true, source: "env" };
  }

  try {
    const existing = readFileSync(AUTH_TOKEN_FILE, "utf8").trim();
    if (existing) return { token: existing, persisted: true, source: "file" };
  } catch {
    // No token file yet.
  }

  const generated = randomBytes(32).toString("hex");
  try {
    mkdirSync(dirname(AUTH_TOKEN_FILE), { recursive: true });
    writeFileSync(AUTH_TOKEN_FILE, `${generated}\n`, { mode: 0o600 });
    chmodSync(AUTH_TOKEN_FILE, 0o600);
    return { token: generated, persisted: true, source: "generated" };
  } catch (err) {
    console.warn(
      `[Matrix Agent] Could not persist local auth token at ${AUTH_TOKEN_FILE}:`,
      err instanceof Error ? err.message : err,
    );
    return { token: "", persisted: false, source: "generated" };
  }
}
