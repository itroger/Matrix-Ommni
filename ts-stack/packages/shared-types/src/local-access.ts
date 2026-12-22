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
 * brackets (`localhost:8000` → `localhost`, `[::1]:8080` → `::1`).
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

/**
 * Loopback hostnames plus the non-wildcard configured bind host and any
 * explicitly trusted extra hosts (`OMNI_ALLOWED_HOSTS`, e.g. the server's
 * Tailscale IP). Extra hosts must be concrete hostnames/IP literals — a
 * wildcard here would undo the DNS-rebinding protection entirely.
 */
export function buildAllowedHostnames(
  configuredHost: string,
  extraHosts: readonly string[] = [],
): Set<string> {
  const allowed = new Set(LOOPBACK_HOSTNAMES);
  const bindHost = configuredHost.trim().toLowerCase();
  const hostname = normalizeHostHeader(bindHost);
  if (hostname && !WILDCARD_BIND_HOSTS.has(bindHost)) {
    allowed.add(hostname);
  }
  for (const extra of extraHosts) {
    const normalized = normalizeHostHeader(extra);
    if (normalized && !WILDCARD_BIND_HOSTS.has(normalized)) {
      allowed.add(normalized);
    }
  }
  return allowed;
}
