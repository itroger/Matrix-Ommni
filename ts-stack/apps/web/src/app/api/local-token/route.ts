import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "::1"]);

function normalizeHostHeader(hostHeader: string | null): string | null {
  const raw = hostHeader?.trim().toLowerCase();
  if (!raw) return null;
  if (raw.startsWith("[")) {
    const end = raw.indexOf("]");
    return end === -1 ? null : raw.slice(1, end);
  }
  const firstColon = raw.indexOf(":");
  const lastColon = raw.lastIndexOf(":");
  if (firstColon !== -1 && firstColon !== lastColon) return raw;
  return firstColon === -1 ? raw : raw.slice(0, firstColon);
}

/**
 * Serves the agent-server's local auth token to the same-origin web UI.
 * Host is restricted to loopback so DNS rebinding cannot read it. The token
 * file is mode 0600, so other local users cannot read it either.
 */
export async function GET(request: Request) {
  const hostname = normalizeHostHeader(request.headers.get("host"));
  if (!hostname || !LOOPBACK_HOSTNAMES.has(hostname)) {
    return NextResponse.json({ error: "Host not allowed" }, { status: 403 });
  }

  try {
    const token = readFileSync(
      join(homedir(), "Library", "Logs", "matrix-agent", "auth-token"),
      "utf8",
    ).trim();
    return NextResponse.json({ token: token || null });
  } catch {
    return NextResponse.json({ token: null });
  }
}
