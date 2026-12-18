import { randomBytes } from "node:crypto";
import {
  LOCAL_AUTH_KEYCHAIN_ACCOUNT,
  LOCAL_AUTH_KEYCHAIN_SERVICE,
  readLocalAuthTokenFromKeychain,
  writeLocalAuthTokenToKeychain,
} from "@matrix-agent/shared-types/local-auth";

// Host validation lives in shared-types so the web route and the
// agent-server can never drift apart.
export {
  buildAllowedHostnames,
  LOOPBACK_HOSTNAMES,
  normalizeHostHeader,
  WILDCARD_BIND_HOSTS,
} from "@matrix-agent/shared-types/local-access";
export {
  LOCAL_AUTH_KEYCHAIN_ACCOUNT,
  LOCAL_AUTH_KEYCHAIN_SERVICE,
} from "@matrix-agent/shared-types/local-auth";

export interface LocalAuthResolution {
  token: string;
  persisted: boolean;
  source: "env" | "keychain" | "generated";
}

/**
 * Resolves the bearer token used by the local API:
 * 1. a non-empty `OMNI_AUTH_TOKEN`;
 * 2. the Keychain item (service `${LOCAL_AUTH_KEYCHAIN_SERVICE}`, account
 *    `${LOCAL_AUTH_KEYCHAIN_ACCOUNT}`) written by a previous start;
 * 3. a freshly generated 32-byte token persisted to the Keychain.
 *
 * Persisting the generated token keeps clients working across restarts while
 * still requiring a secret for local API/SSE access. The Keychain is used
 * instead of a file so sysdiagnose / log-cleanup tooling never sees it.
 */
export function resolveLocalAuthToken(configuredToken: string): LocalAuthResolution {
  const trimmed = configuredToken.trim();
  if (trimmed) {
    return { token: trimmed, persisted: true, source: "env" };
  }

  const existing = readLocalAuthTokenFromKeychain();
  if (existing) return { token: existing, persisted: true, source: "keychain" };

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
