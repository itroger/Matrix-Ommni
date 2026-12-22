import type { CoreConfig } from "@matrix-agent/core-infra";
import {
  ClientError,
  isFileNotFoundError,
  isForbiddenError,
  isInvalidRequestError,
  isLocationNotFoundError,
  isServiceUnavailableError,
  isUnauthorizedError,
  OpenCode,
  type OpenCodeClient,
  Service,
} from "./sdk.ts";

const CONNECTION_FAILURE_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ECONNABORTED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EPIPE",
  "ETIMEDOUT",
]);

const CONNECTION_FAILURE_CODE_PATTERN = new RegExp(
  `\\b(?:${[...CONNECTION_FAILURE_CODES].join("|")})\\b`,
);

export interface OpenCodeConnectionState {
  configuredUrl?: string;
  configuredClient?: OpenCodeClient;
  ensuring?: ReturnType<typeof Service.ensure>;
  discoveredUrl: string | null;
  availability?: { until: number; probe: Promise<boolean> };
}

export interface OpenCodeHealth {
  ok: boolean;
  version?: string;
  url?: string;
  error?: string;
}

function configuredHeaders(config: CoreConfig): Record<string, string> | undefined {
  if (!config.OPENCODE_SERVER_PASSWORD) return undefined;
  return {
    authorization: `Basic ${Buffer.from(
      `${config.OPENCODE_SERVER_USERNAME}:${config.OPENCODE_SERVER_PASSWORD}`,
    ).toString("base64")}`,
  };
}

export function createOpenCodeConnection(config: CoreConfig): OpenCodeConnectionState {
  if (!config.OPENCODE_SERVER_URL) return { discoveredUrl: null };
  const configuredUrl = config.OPENCODE_SERVER_URL.replace(/\/+$/, "");
  const headers = configuredHeaders(config);
  const configuredClient = OpenCode.make({
    baseUrl: configuredUrl,
    ...(headers ? { headers } : {}),
  });
  return {
    configuredUrl,
    configuredClient,
    discoveredUrl: null,
  };
}

/**
 * Errors that describe a rejected request or missing resource rather than an
 * unavailable OpenCode dependency. Neither local file fallback nor service
 * discovery may mask these errors. Classify by SDK error shape instead of
 * matching natural-language top-level messages, which can mention
 * "unavailable" or "socket" while still being an authorization failure.
 */
function isNonFallbackOpenCodeError(error: unknown): boolean {
  return (
    isForbiddenError(error) ||
    isUnauthorizedError(error) ||
    isInvalidRequestError(error) ||
    isFileNotFoundError(error) ||
    isLocationNotFoundError(error)
  );
}

function causesOf(error: unknown): readonly unknown[] {
  const causes: unknown[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    causes.push(current);
    current = (current as { cause?: unknown }).cause;
  }
  return causes;
}

function isConnectionFailureCause(error: unknown): boolean {
  for (const cause of causesOf(error)) {
    if (!(cause instanceof Error)) continue;
    const code = (cause as Error & { code?: unknown }).code;
    if (typeof code === "string" && CONNECTION_FAILURE_CODES.has(code)) return true;
    if (CONNECTION_FAILURE_CODE_PATTERN.test(cause.message)) return true;
  }
  return false;
}

function isTimeoutCause(error: unknown): boolean {
  return causesOf(error).some(
    (cause) =>
      typeof cause === "object" &&
      cause !== null &&
      (cause as { name?: unknown }).name === "TimeoutError",
  );
}

class MissingOpenCodeService extends Error {}

function isServiceUnavailableFailure(error: unknown): boolean {
  if (error instanceof MissingOpenCodeService) return true;
  if (isServiceUnavailableError(error)) return true;
  // server.info returns undeclared 503 as ClientError("UnexpectedStatus").
  return (
    error instanceof ClientError &&
    error.reason === "UnexpectedStatus" &&
    (error.cause as { status?: unknown } | undefined)?.status === 503
  );
}

/**
 * Local file search may degrade on structured transport/offline failures.
 * Permission, authentication, validation and not-found errors must surface
 * intact, and unknown errors are rethrown unchanged.
 */
export function canFallbackToLocalFiles(error: unknown): boolean {
  if (isNonFallbackOpenCodeError(error)) return false;
  if (error instanceof ClientError && error.reason === "Transport") return true;
  return isServiceUnavailableFailure(error);
}

/**
 * Service discovery may switch to another OpenCode instance only when the
 * configured server clearly cannot serve the request: an explicit connection
 * failure, a structured service-unavailable failure, or the expected 800ms
 * probe timeout. Authentication failures, unexpected HTTP statuses, aborts and
 * unknown transport failures must surface instead of silently switching.
 */
function canDiscoverAlternative(error: unknown): boolean {
  if (isNonFallbackOpenCodeError(error)) return false;
  if (isServiceUnavailableFailure(error)) return true;
  if (isTimeoutCause(error)) return true;
  if (!(error instanceof ClientError) || error.reason !== "Transport") return false;
  return isConnectionFailureCause(error.cause);
}

// Health and MCP discovery probe concurrently. Only share the pending startup:
// the SDK rechecks registration and credentials after a service restart.
function ensureLocalService(state: OpenCodeConnectionState, port?: string) {
  if (state.ensuring) return state.ensuring;
  if (port && (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535))
    throw new Error("Invalid OPENCODE_PORT");
  const start = port
    ? Service.ensure({
        command: ["opencode", "serve", "--service", "--hostname", "127.0.0.1", "--port", port],
      })
    : Service.ensure();
  state.ensuring = start.finally(() => {
    state.ensuring = undefined;
  });
  return state.ensuring;
}

/**
 * Resolves the OpenCode client. An explicitly configured `OPENCODE_SERVER_URL`
 * always wins when reachable, so local OpenCode delegations and native calls
 * cannot silently attach to an unrelated auto-discovered OpenCode instance.
 * Local service resolution is only a fallback for an explicit connection failure,
 * service unavailable, or the expected probe timeout; authentication and
 * other errors from the configured server must surface unchanged.
 */
export async function resolveOpenCodeClient(
  state: OpenCodeConnectionState,
  config: CoreConfig,
): Promise<OpenCodeClient> {
  if (config.OPENCODE_ENABLED === false) throw new Error("OpenCode disabled");
  let probeError: unknown;
  if (state.configuredClient && state.configuredUrl) {
    try {
      await state.configuredClient.server.info({ signal: AbortSignal.timeout(800) });
      state.discoveredUrl = state.configuredUrl;
      return state.configuredClient;
    } catch (error) {
      if (!canDiscoverAlternative(error)) throw error;
      probeError = error;
    }
  }

  const endpoint = config.OPENCODE_AUTOSTART
    ? await ensureLocalService(state, config.OPENCODE_PORT)
    : await Service.discover();
  if (!endpoint) {
    throw probeError ?? new MissingOpenCodeService("No shared OpenCode service found");
  }
  state.discoveredUrl = endpoint.url.replace(/\/+$/, "");
  return OpenCode.make({ baseUrl: state.discoveredUrl, headers: Service.headers(endpoint) });
}

export async function checkOpenCodeHealth(
  state: OpenCodeConnectionState,
  config: CoreConfig,
  resolveClient: () => Promise<OpenCodeClient> = () => resolveOpenCodeClient(state, config),
): Promise<OpenCodeHealth> {
  try {
    const client = await resolveClient();
    const info = await client.server.info({ signal: AbortSignal.timeout(1500) });
    return {
      ok: true,
      version: info.version,
      url: state.discoveredUrl ?? config.OPENCODE_SERVER_URL,
    };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function probeOpenCodeAvailability(
  state: OpenCodeConnectionState,
  config: CoreConfig,
  checkHealth: () => Promise<OpenCodeHealth>,
): Promise<boolean> {
  if (config.OPENCODE_ENABLED === false) return false;
  const now = Date.now();
  if (!state.availability || now >= state.availability.until) {
    state.availability = {
      until: now + 5000,
      probe: checkHealth().then(
        ({ ok }) => ok,
        () => false,
      ),
    };
  }
  return state.availability.probe;
}
