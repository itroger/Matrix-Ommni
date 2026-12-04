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
// Host validation lives in shared-types so the web route and the
// agent-server can never drift apart.
export {
  LOOPBACK_HOSTNAMES,
  WILDCARD_BIND_HOSTS,
  normalizeHostHeader,
  buildAllowedHostnames,
} from "@matrix-agent/shared-types/local-access";

export const PLACEHOLDER_AUTH_TOKEN = "change-me-in-tailscale-or-local";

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
