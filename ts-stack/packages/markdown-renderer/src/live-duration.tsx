/**
 * live-duration.tsx
 *
 * Live elapsed-time primitives shared by the reasoning capsule, tool rows and
 * the activity fold. While a step is running the label ticks every 100ms
 * ("正在思考 3.2s"); once it finishes the same component freezes on the final
 * duration. Kept host-agnostic (no Next.js / native APIs) and SSR-safe: the
 * first render always shows the duration measured from `startedAtMs`, so
 * server and client markup match before the interval kicks in.
 */

import { useEffect, useState } from "react";

/** Compact duration for live timers: always 0.1s precision under a minute. */
export function formatLiveDuration(ms: number): string {
  const clamped = Math.max(0, ms);
  if (clamped < 60_000) {
    // Round first so the label never flashes "60.0s" right before "1m 0s".
    const seconds = Math.round(clamped / 100) / 10;
    return seconds < 60 ? `${seconds.toFixed(1)}s` : "1m 0s";
  }
  const minutes = Math.floor(clamped / 60_000);
  const seconds = Math.floor((clamped % 60_000) / 1000);
  return `${minutes}m ${seconds}s`;
}

/**
 * Ticking clock. Returns `Date.now()` sampled at `intervalMs` while `running`;
 * otherwise holds the last sample. The initial state is `fallback` so the
 * server-rendered and first client-rendered labels are identical.
 */
export function useNow(running: boolean, fallback: number, intervalMs = 100): number {
  const [now, setNow] = useState(fallback);
  useEffect(() => {
    if (!running) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [running, intervalMs]);
  return now;
}

export function LiveDuration({
  startedAtMs,
  completedAtMs,
  running,
  className,
}: {
  /** Step start (epoch ms). Falls back to the mount time when omitted. */
  startedAtMs?: number;
  /** Step end (epoch ms); used to freeze the label once finished. */
  completedAtMs?: number;
  running: boolean;
  className?: string;
}) {
  // Missing start timestamps (older persisted messages, legacy bridge rows)
  // still get a meaningful timer that counts from when the row appeared.
  const [fallbackStart] = useState(() => Date.now());
  const start = startedAtMs ?? fallbackStart;
  const now = useNow(running, completedAtMs ?? start);
  const end = running ? now : (completedAtMs ?? now);
  return (
    <span className={className ?? "font-mono tabular-nums"}>
      {formatLiveDuration(end - start)}
    </span>
  );
}
