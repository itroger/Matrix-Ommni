import { readLocalAuthToken } from "@matrix-agent/shared-types/local-auth";
import { LOOPBACK_HOSTNAMES, normalizeHostHeader } from "@matrix-agent/shared-types/local-access";
import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

/**
 * Serves the agent-server's local auth token to the same-origin web UI.
 * Host is restricted to loopback so DNS rebinding cannot read it. The token
 * itself lives in the macOS Keychain (legacy log-file fallback during
 * migration), so other local users cannot read it either.
 */
export async function GET(request: Request) {
  const hostname = normalizeHostHeader(request.headers.get("host"));
  if (!hostname || !LOOPBACK_HOSTNAMES.has(hostname)) {
    return NextResponse.json({ error: "Host not allowed" }, { status: 403 });
  }

  const token = readLocalAuthToken();
  return NextResponse.json(
    { token: token || null },
    { headers: { "Cache-Control": "no-store", Pragma: "no-cache" } },
  );
}
