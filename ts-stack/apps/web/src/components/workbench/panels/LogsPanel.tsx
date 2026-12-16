import type {
  LogStreamSummary,
  LogsCatalog,
  LogTailResponse,
  OmniClient,
} from "@matrix-agent/client-sdk";
import { RefreshIcon, TerminalIcon } from "@matrix-agent/markdown-renderer";
import { useCallback, useEffect, useRef, useState } from "react";
import { cn } from "../../../lib/cn.ts";
import { Button } from "../../ui/button.tsx";

// =============================================================================
// 6. Logs Panel (agent-server console output, tailed from ~/Library/Logs)
// =============================================================================

const LOG_STREAM_LABELS: Record<LogStreamSummary["id"], string> = {
  combined: "全部 (脚本启动)",
  stdout: "stdout",
  stderr: "stderr",
};

const LOG_LINE_OPTIONS = [200, 500, 1000, 2000] as const;
const LOG_AUTO_REFRESH_MS = 3000;

export function LogsPanel({ client }: { client: OmniClient }) {
  const [catalog, setCatalog] = useState<LogsCatalog | null>(null);
  const [activeStream, setActiveStream] = useState<LogStreamSummary["id"] | null>(null);
  const [lineCount, setLineCount] = useState<number>(500);
  const [tail, setTail] = useState<LogTailResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [autoRefresh, setAutoRefresh] = useState(true);
  const preRef = useRef<HTMLPreElement | null>(null);
  const tailSeqRef = useRef(0);
  const activeStreamRef = useRef<LogStreamSummary["id"] | null>(null);
  activeStreamRef.current = activeStream;
  const lineCountRef = useRef<number>(lineCount);
  lineCountRef.current = lineCount;

  const loadTail = useCallback(
    async (stream: LogStreamSummary["id"], lines: number) => {
      const seq = ++tailSeqRef.current;
      const nextTail = await client.getLogTail(stream, lines);
      if (seq === tailSeqRef.current) {
        setTail(nextTail);
      }
    },
    [client],
  );

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const nextCatalog = await client.getLogsCatalog();
      setCatalog(nextCatalog);
      const currentStream = activeStreamRef.current;
      const nextStream =
        currentStream && nextCatalog.streams.some((s) => s.id === currentStream)
          ? currentStream
          : (nextCatalog.streams[0]?.id ?? null);
      if (nextStream !== currentStream) {
        setActiveStream(nextStream);
      }
      if (nextStream) {
        await loadTail(nextStream, lineCountRef.current);
      } else {
        setTail(null);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "加载 agent-server 日志失败");
    } finally {
      setLoading(false);
    }
  }, [client, loadTail]);

  // Initial catalog + tail load on mount (never re-runs when activeStream updates).
  useEffect(() => {
    void refresh();
  }, [refresh]);

  // Refetch tail when the user switches streams or changes lineCount.
  const prevStreamLineRef = useRef<{ stream: LogStreamSummary["id"] | null; lines: number }>({
    stream: null,
    lines: lineCount,
  });
  useEffect(() => {
    const prev = prevStreamLineRef.current;
    prevStreamLineRef.current = { stream: activeStream, lines: lineCount };
    // Skip the initial null -> firstStream transition handled by refresh().
    if (!activeStream || prev.stream === null) return;
    if (prev.stream === activeStream && prev.lines === lineCount) return;
    void loadTail(activeStream, lineCount).catch((err) => {
      setError(err instanceof Error ? err.message : "加载 agent-server 日志失败");
    });
  }, [activeStream, lineCount, loadTail]);

  // Background tail polling (keeps the console live without refetching the
  // catalog every tick).
  useEffect(() => {
    if (!autoRefresh || !activeStream) return;
    const timer = setInterval(() => {
      void loadTail(activeStream, lineCount).catch(() => {});
    }, LOG_AUTO_REFRESH_MS);
    return () => clearInterval(timer);
  }, [autoRefresh, activeStream, lineCount, loadTail]);

  // Follow mode: keep the viewport pinned to the newest lines.
  useEffect(() => {
    const el = preRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [tail?.content]);

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2.5 p-3.5">
      {error && (
        <div className="rounded-lg border border-crimson/30 bg-crimson/10 px-3 py-2 text-xs text-crimson">
          {error}
        </div>
      )}

      <section className="flex min-h-0 flex-1 flex-col rounded-xl border border-border bg-surface p-3">
        <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <h3 className="text-xs font-semibold text-ink">agent-server 控制台日志</h3>
            <p className="mt-0.5 truncate font-mono text-[11px] text-ink-dim">
              {catalog?.dir ?? "…"}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <label className="flex cursor-pointer items-center gap-1 text-xs text-ink-muted">
              <input
                type="checkbox"
                checked={autoRefresh}
                onChange={(e) => setAutoRefresh(e.target.checked)}
                className="h-3 w-3 accent-[var(--color-terracotta,#C86242)]"
              />
              自动刷新
            </label>
            <select
              value={lineCount}
              onChange={(e) => setLineCount(Number(e.target.value))}
              className="rounded-md border border-border bg-canvas px-1.5 py-1 font-mono text-[11px] text-ink"
            >
              {LOG_LINE_OPTIONS.map((n) => (
                <option key={n} value={n}>
                  {n} 行
                </option>
              ))}
            </select>
            <Button
              variant="ghost"
              size="icon"
              onClick={() => void refresh()}
              title="重新加载日志"
            >
              <RefreshIcon className="h-3.5 w-3.5" />
            </Button>
          </div>
        </div>

        {/* Stream switcher: combined (manual start) vs stdout/stderr (launchd) */}
        <div className="mb-2 flex flex-wrap items-center gap-1.5">
          {(catalog?.streams ?? []).map((stream) => (
            <button
              key={stream.id}
              type="button"
              onClick={() => setActiveStream(stream.id)}
              className={cn(
                "rounded-md border px-2 py-0.5 font-mono text-[11px] transition-colors cursor-pointer",
                activeStream === stream.id
                  ? "border-amber/40 bg-canvas text-ink"
                  : "border-transparent text-ink-dim hover:bg-surface-hover hover:text-ink-muted",
              )}
            >
              {LOG_STREAM_LABELS[stream.id]}
            </button>
          ))}
          {catalog && catalog.streams.length > 0 && tail && (
            <span className="ml-auto font-mono text-[10px] text-ink-dim">
              {tail.lines} 行 · {(tail.sizeBytes / 1024).toFixed(1)} KB
              {tail.truncated ? " · 已截取尾部" : ""}
            </span>
          )}
        </div>

        {loading && !tail ? (
          <div className="py-4 text-center font-mono text-xs text-ink-dim">加载中...</div>
        ) : catalog && catalog.streams.length === 0 ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
            <p className="text-xs font-medium text-ink-muted">未发现日志文件</p>
            <p className="max-w-xs text-xs text-ink-dim">
              通过 infra/scripts/start-all.sh 启动时日志写入
              agent-server.log；launchd 常驻模式则拆分为 stdout / stderr 两个文件。
            </p>
          </div>
        ) : (
          <pre
            ref={preRef}
            className="min-h-0 flex-1 overflow-auto rounded-lg border border-border bg-canvas px-2.5 py-2 font-mono text-[11px] leading-[1.55] whitespace-pre-wrap break-all text-ink-muted"
          >
            {tail?.content?.trim()
              ? tail.content
              : "（当前窗口内暂无日志输出）"}
          </pre>
        )}
      </section>
    </div>
  );
}
