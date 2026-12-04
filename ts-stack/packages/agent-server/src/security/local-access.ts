import { randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import {
  LEGACY_AUTH_TOKEN_FILE,
  LOCAL_AUTH_KEYCHAIN_ACCOUNT,
  LOCAL_AUTH_KEYCHAIN_SERVICE,
  readLocalAuthTokenFromKeychain,
  readLegacyAuthTokenFile,
  writeLocalAuthTokenToKeychain,
} from "@matrix-agent/shared-types/local-auth";

export {
  LOCAL_AUTH_KEYCHAIN_ACCOUNT,
  LOCAL_AUTH_KEYCHAIN_SERVICE,
  LEGACY_AUTH_TOKEN_FILE,
} from "@matrix-agent/shared-types/local-auth";

export const PLACEHOLDER_AUTH_TOKEN = "change-me-in-tailscale-or-local";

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
  source: "env" | "keychain" | "legacy-file" | "generated";
}

/**
 * Resolves the bearer token used by the local API:
 * 1. a real (non-placeholder) `OMNI_AUTH_TOKEN`;
 * 2. the Keychain item (service `${LOCAL_AUTH_KEYCHAIN_SERVICE}`, account
 *    `${LOCAL_AUTH_KEYCHAIN_ACCOUNT}`) written by a previous start;
 * 3. a legacy `auth-token` file under `~/Library/Logs`, migrated into the
 *    Keychain and removed on first read;
 * 4. a freshly generated 32-byte token persisted to the Keychain.
 *
 * Persisting the generated token keeps clients working across restarts while
 * still requiring a secret for local API/SSE access. The Keychain is used
 * instead of a file so sysdiagnose / log-cleanup tooling never sees it.
 */
export function resolveLocalAuthToken(configuredToken: string): LocalAuthResolution {
  const trimmed = configuredToken.trim();
  if (trimmed && trimmed !== PLACEHOLDER_AUTH_TOKEN) {
    return { token: trimmed, persisted: true, source: "env" };
  }

  const existing = readLocalAuthTokenFromKeychain();
  if (existing) return { token: existing, persisted: true, source: "keychain" };

  // One-time migration from the old log-directory token file.
  const legacy = readLegacyAuthTokenFile();
  if (legacy) {
    try {
      writeLocalAuthTokenToKeychain(legacy);
      rmSync(LEGACY_AUTH_TOKEN_FILE, { force: true });
      return { token: legacy, persisted: true, source: "keychain" };
    } catch {
      // Keychain unavailable: keep serving with the legacy file token.
      return { token: legacy, persisted: true, source: "legacy-file" };
    }
  }

  const generated = randomBytes(32).toString("hex");
  try {
    writeLocalAuthTokenToKeychain(generated);
    return { token: generated, persisted: true, source: "generated" };
  } catch (err) {
    console.warn(
      `[Matrix Agent] Could not persist local auth token to the macOS Keychain ` +
        `(${LOCAL_AUTH_KEYCHAIN_SERVICE} / ${LOCAL_AUTH_KEYCHAIN_ACCOUNT}):`,
      err instanceof Error ? err.message : err,
    );
    return { token: "", persisted: false, source: "generated" };
  }
}
