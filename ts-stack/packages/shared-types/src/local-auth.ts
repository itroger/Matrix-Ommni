import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Single source of truth for how local clients discover the agent-server
 * bearer token on macOS.
 *
 * The token is stored as a generic-password Keychain item. The `security`
 * CLI is used instead of a native module so the same code works under bun,
 * node and Next.js without extra dependencies.
 */
export const LOCAL_AUTH_KEYCHAIN_SERVICE = "com.matrix-agent.server";
export const LOCAL_AUTH_KEYCHAIN_ACCOUNT = "local-api-token";

/**
 * Pre-Keychain storage location. `~/Library/Logs` is swept by sysdiagnose,
 * feedback tools and log-cleanup scripts, so the file is read only once for
 * migration into the Keychain and then removed (by the agent-server).
 */
export const LEGACY_AUTH_TOKEN_FILE = join(
  homedir(),
  "Library",
  "Logs",
  "matrix-agent",
  "auth-token",
);

/**
 * Quotes a value for `security`'s interactive command parser. Tokens are
 * passed via stdin (`security -i`) so the secret never appears in process
 * arguments (`ps` output).
 */
function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/**
 * Wall-clock budget for `security` CLI calls. Without this, a locked/hung
 * keychain prompt could freeze the caller indefinitely — these are
 * synchronous (execFileSync) calls on the startup path.
 */
const SECURITY_TIMEOUT_MS = 10_000;

function runSecurityInteractive(command: string): void {
  execFileSync("security", ["-i", "-q"], {
    input: `${command}\n`,
    encoding: "utf8",
    stdio: ["pipe", "ignore", "pipe"],
    timeout: SECURITY_TIMEOUT_MS,
    killSignal: "SIGKILL",
  });
}

/** Reads the token from the macOS Keychain, or null if absent/locked. */
export function readLocalAuthTokenFromKeychain(): string | null {
  try {
    const out = execFileSync(
      "security",
      [
        "find-generic-password",
        "-s",
        LOCAL_AUTH_KEYCHAIN_SERVICE,
        "-a",
        LOCAL_AUTH_KEYCHAIN_ACCOUNT,
        "-w",
      ],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: SECURITY_TIMEOUT_MS,
        killSignal: "SIGKILL",
      },
    );
    const token = out.trim();
    return token || null;
  } catch {
    return null;
  }
}

/**
 * Creates or updates (`-U`) the Keychain item. Throws when the Keychain is
 * unavailable (e.g. non-macOS, headless CI without a login keychain).
 */
export function writeLocalAuthTokenToKeychain(token: string): void {
  if (!token.trim()) throw new Error("Refusing to store an empty auth token.");
  runSecurityInteractive(
    `add-generic-password -U -s ${shellQuote(LOCAL_AUTH_KEYCHAIN_SERVICE)} ` +
      `-a ${shellQuote(LOCAL_AUTH_KEYCHAIN_ACCOUNT)} -w ${shellQuote(token.trim())}`,
  );
}

/** Reads the legacy token file, or null if absent. Does not migrate. */
export function readLegacyAuthTokenFile(): string | null {
  try {
    const token = readFileSync(LEGACY_AUTH_TOKEN_FILE, "utf8").trim();
    return token || null;
  } catch {
    return null;
  }
}

/**
 * Convenience for read-only clients (CLI / Web): Keychain first, falling back
 * to the legacy file during the migration window.
 */
export function readLocalAuthToken(): string | null {
  return readLocalAuthTokenFromKeychain() ?? readLegacyAuthTokenFile();
}
