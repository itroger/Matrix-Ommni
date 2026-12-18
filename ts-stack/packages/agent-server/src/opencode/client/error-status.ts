import {
  isCommandNotFoundError,
  isConflictError,
  isFileNotFoundError,
  isForbiddenError,
  isFormNotFoundError,
  isInvalidRequestError,
  isLocationNotFoundError,
  isServiceUnavailableError,
  isSessionNotFoundError,
  isSkillNotFoundError,
  isUnauthorizedError,
} from "./sdk.ts";

/**
 * Maps OpenCode SDK/client errors onto the Matrix product HTTP error statuses
 * used by OpenCode capability and filesystem routes.
 */
export function classifyOpenCodeErrorStatus(err: unknown): 400 | 403 | 404 | 409 | 502 | 503 {
  if (err && typeof err === "object") {
    const status = (err as { status?: unknown }).status;
    if (status === 400) return 400;
    if (status === 403) return 403;
    if (status === 404) return 404;
    if (status === 409) return 409;
    if (status === 503) return 503;
  }
  if (isInvalidRequestError(err)) return 400;
  if (isForbiddenError(err) || isUnauthorizedError(err)) return 403;
  if (
    isCommandNotFoundError(err) ||
    isFileNotFoundError(err) ||
    isFormNotFoundError(err) ||
    isLocationNotFoundError(err) ||
    isSessionNotFoundError(err) ||
    isSkillNotFoundError(err)
  ) {
    return 404;
  }
  if (isConflictError(err)) return 409;
  if (isServiceUnavailableError(err)) return 503;
  if (err && typeof err === "object") {
    const tag = String(
      (err as { _tag?: unknown; name?: unknown })._tag ??
        (err as { _tag?: unknown; name?: unknown }).name ??
        "",
    );
    if (/NotFound/i.test(tag)) return 404;
    if (/Conflict/i.test(tag)) return 409;
    if (/ServiceUnavailable/i.test(tag)) return 503;
    if (/Forbidden|Unauthorized/i.test(tag)) return 403;
    if (/InvalidRequest/i.test(tag)) return 400;
  }
  const msg = err instanceof Error ? err.message : String(err);
  if (/not found/i.test(msg)) return 404;
  if (/unavailable|ECONNREFUSED/i.test(msg)) return 503;
  if (/forbidden|permission denied|unauthorized/i.test(msg)) return 403;
  if (/invalid request/i.test(msg)) return 400;
  return 502;
}
