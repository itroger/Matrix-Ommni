/**
 * Shared HTTP constants, error class, and fetch helpers for Matrix-specific
 * endpoints (`/api/mastra/matrix/*`).
 */

export const MATRIX_API = "/api/mastra/matrix";
export const NATIVE_API = "/api/mastra";
export const MATRIX_AGENT_ID = "matrixChat";
export const MATRIX_RESOURCE_ID = "matrix-chat";
export const WORKING_MEMORY_THREAD_ID = "matrix-working-memory-anchor";

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface OmniHttpContext {
  readonly baseUrl: string;
  readonly authToken?: string;
  readonly fetchImpl: FetchLike;
  headers(extra?: Record<string, string>): Record<string, string>;
}

/**
 * Structured HTTP error thrown by `OmniClient` Matrix endpoints.
 * Keeps `Error.message` backward-compatible (`<op> failed: <status> [body]`)
 * while exposing `status`, `operation`, and optional response `body`.
 */
export class MatrixClientError extends Error {
  readonly status: number;
  readonly operation: string;
  readonly body?: string;

  constructor(operation: string, status: number, body?: string) {
    super(body ? `${operation} failed: ${status} ${body}` : `${operation} failed: ${status}`);
    this.name = "MatrixClientError";
    this.status = status;
    this.operation = operation;
    this.body = body;
  }
}

export interface RequestOptions {
  method?: string;
  body?: unknown;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  includeErrorBody?: boolean;
}

export async function requestJson<T>(
  ctx: OmniHttpContext,
  operation: string,
  path: string,
  options: RequestOptions = {},
): Promise<T> {
  const res = await ctx.fetchImpl(`${ctx.baseUrl}${path}`, {
    ...(options.method ? { method: options.method } : {}),
    headers: ctx.headers(options.headers),
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  });
  if (!res.ok) {
    const errBody = options.includeErrorBody ? await res.text().catch(() => "") : undefined;
    throw new MatrixClientError(operation, res.status, errBody || undefined);
  }
  return (await res.json()) as T;
}

export async function requestVoid(
  ctx: OmniHttpContext,
  operation: string,
  path: string,
  options: RequestOptions = {},
): Promise<void> {
  const res = await ctx.fetchImpl(`${ctx.baseUrl}${path}`, {
    ...(options.method ? { method: options.method } : {}),
    headers: ctx.headers(options.headers),
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  });
  if (!res.ok) {
    const errBody = options.includeErrorBody ? await res.text().catch(() => "") : undefined;
    throw new MatrixClientError(operation, res.status, errBody || undefined);
  }
}
