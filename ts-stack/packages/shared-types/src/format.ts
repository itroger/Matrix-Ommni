/** Shared, locale-stable timestamp/duration formatting for all TS clients. */

/**
 * Quiet HH:mm clock label. Accepts either an ISO string or epoch ms as the
 * second argument so hosts with richer timing data (e.g. `completedAtMs`) do
 * not need their own copy.
 */
export function formatClock(
  iso?: string,
  msOrFallback?: number | string,
): string {
  const date =
    typeof msOrFallback === "number"
      ? new Date(msOrFallback)
      : iso
        ? new Date(iso)
        : null;
  if (!date || Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

/** Turn duration label (e.g. `3.2s`), or "" when either bound is missing. */
export function formatElapsedMs(
  startedAtMs?: number,
  completedAtMs?: number,
): string {
  if (!startedAtMs || !completedAtMs) return "";
  return `${Math.max(0.1, (completedAtMs - startedAtMs) / 1000).toFixed(1)}s`;
}
