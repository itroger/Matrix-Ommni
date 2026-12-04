/**
 * Single source of truth for local-access host validation, shared by the
 * agent-server (bind-host awareness) and the web route (DNS-rebinding
 * guard). Keep this file free of Node-specific imports so it stays usable
 * from every workspace package.
 */

/** Hostnames always accepted for local API traffic. */
export const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "::1"]);

/** Bind hosts that match every interface and therefore add no hostname. */
export const WILDCARD_BIND_HOSTS = new Set(["0.0.0.0", "::", "[::]", ""]);

/**
 * Extracts the hostname from a `Host` header, dropping the port and IPv6
 * brackets (`localhost:3001` → `localhost`, `[::1]:3000` → `::1`).
 */
export function normalizeHostHeader(hostHeader: string | undefined | null): string | null {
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

/** Loopback hostnames plus the non-wildcard configured bind host. */
export function buildAllowedHostnames(configuredHost: string): Set<string> {
  const allowed = new Set(LOOPBACK_HOSTNAMES);
  const bindHost = configuredHost.trim().toLowerCase();
  const hostname = normalizeHostHeader(bindHost);
  if (hostname && !WILDCARD_BIND_HOSTS.has(bindHost)) {
    allowed.add(hostname);
  }
  return allowed;
}
