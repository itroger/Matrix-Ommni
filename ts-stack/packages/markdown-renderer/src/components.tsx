/**
 * components.tsx
 *
 * Shared chat-transcript UI primitives (Web workbench + WKWebView render
 * bundle). Everything here is presentational and host-agnostic: no Next.js,
 * no Vite, no native APIs. Hosts inject behavior (clipboard, labels) via props.
 */

import type { ActivityPart, RunPhase } from "@matrix-agent/shared-types";
import { summarizeActivity } from "@matrix-agent/shared-types";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { CheckIcon, ChevronIcon, CopyIcon, MatrixLogoIcon, TerminalIcon } from "./icons.tsx";
import { LiveDuration } from "./live-duration.tsx";
import { ReasoningMarkdown, reasoningTail } from "./streamdown.tsx";

export function cn(...classes: Array<string | false | null | undefined>): string {
  return classes.filter(Boolean).join(" ");
}

// ---------------------------------------------------------------------------
// Tool shape — a minimal structural type satisfied by persisted transcript
// parts and native bridge messages alike.
// ---------------------------------------------------------------------------

export interface ToolLike {
  callId?: string;
  toolName?: string;
  args?: Record<string, unknown>;
  status: string;
  result?: unknown;
  startedAtMs?: number;
  completedAtMs?: number;
}

/**
 * Returns the tool name reported by the engine. Older clients that received
 * the generic "tool" placeholder no longer get a guessed name.
 */
export function displayToolName(tool: ToolLike): string {
  return tool.toolName || "tool";
}

/** One-line, human-readable preview of the most meaningful tool argument. */
export function toolArgPreview(args: Record<string, unknown> | undefined): string {
  if (!args) return "";
  for (const key of ["command", "path", "filePath", "pattern", "query", "url", "description"]) {
    const value = args[key];
    if (typeof value === "string" && value.trim()) return value.trim().replace(/\s+/g, " ");
  }
  return "";
}

export function formatToolResult(result: unknown): string {
  if (result === null || result === undefined) return "";
  if (typeof result === "string") return result;
  if (Array.isArray(result)) {
    const text = result
      .map((part) =>
        part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string"
          ? (part as { text: string }).text
          : "",
      )
      .filter(Boolean)
      .join("\n");
    if (text) return text;
  }
  // Image results carry megabytes of base64; summarize instead of dumping.
  const image = extractImageResult(result);
  if (image) return image.summary;
  try {
    return JSON.stringify(result, null, 2) ?? "";
  } catch {
    return String(result);
  }
}

// ---------------------------------------------------------------------------
// Image tool results (image.generate / image.edit)
// ---------------------------------------------------------------------------

export interface ImageToolResult {
  /** Primary display URL (thumbnailUrl when present, else full url or data: URI). */
  dataUrl: string;
  /** Full-resolution URL (asset url or data: URI) for fullscreen & download. */
  fullUrl: string;
  /** Optional thumbnail URL for fast inline preview. */
  thumbnailUrl?: string;
  /** Managed asset identifier when served via Matrix asset endpoints. */
  assetId?: string;
  width: number;
  height: number;
  path?: string;
  summary: string;
}

function isSafeRelativeAssetUrl(url: string): boolean {
  const trimmed = url.trim();
  return (
    trimmed.startsWith("/") &&
    !trimmed.startsWith("//") &&
    !trimmed.includes("..") &&
    !/[\r\n]/.test(trimmed)
  );
}

/**
 * Recognizes an image payload produced by the builtin image tools:
 * - Asset-reference format: `{ kind: "image", assetId, mimeType, url, thumbnailUrl?, width, height }`
 * - Legacy inline Base64 format: `{ kind: "image", mimeType, data (base64), width, height, path }`
 * Prefers lightweight asset references when available and falls back to inline
 * Base64 for historical messages.
 */
export function extractImageResult(result: unknown): ImageToolResult | null {
  if (!result || typeof result !== "object" || Array.isArray(result)) return null;
  const rec = result as Record<string, unknown>;
  const mime = typeof rec.mimeType === "string" ? rec.mimeType : "";
  if (!mime.startsWith("image/") || mime.toLowerCase() === "image/svg+xml") return null;

  const rawData = typeof rec.data === "string" ? rec.data : "";
  const rawUrl = typeof rec.url === "string" ? rec.url.trim() : "";
  const rawThumb = typeof rec.thumbnailUrl === "string" ? rec.thumbnailUrl.trim() : "";
  const assetId =
    typeof rec.assetId === "string" && rec.assetId.trim() ? rec.assetId.trim() : undefined;

  const safeUrl = rawUrl && isSafeRelativeAssetUrl(rawUrl) ? rawUrl : "";
  const safeThumb = rawThumb && isSafeRelativeAssetUrl(rawThumb) ? rawThumb : "";
  const inlineDataUrl = rawData ? `data:${mime};base64,${rawData}` : "";

  // Prefer embedded PNG bytes when present. Asset URLs point at the agent
  // server and require its Bearer token + origin, which plain <img> tags in the
  // Web workbench / app:// WKWebView cannot supply; inline data works in every
  // host (including historical sessions and the separate image service port).
  const fullUrl = inlineDataUrl || safeUrl;
  const displayUrl = inlineDataUrl || safeThumb || fullUrl;
  if (!displayUrl || !fullUrl) return null;

  const width = Number(rec.width) || 0;
  const height = Number(rec.height) || 0;
  const path = typeof rec.path === "string" ? rec.path : undefined;
  const dims = width && height ? `${width}×${height}` : "";
  return {
    dataUrl: displayUrl,
    fullUrl,
    ...(safeThumb ? { thumbnailUrl: safeThumb } : {}),
    ...(assetId ? { assetId } : {}),
    width,
    height,
    ...(path ? { path } : {}),
    summary: [rec.kind === "image" ? "已生成图片" : "图片", dims].filter(Boolean).join(" "),
  };
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.max(1, Math.round(ms))}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`;
}

// ---------------------------------------------------------------------------
// Small shared atoms
// ---------------------------------------------------------------------------

export function ThinkingDots({
  label,
  startedAtMs,
}: {
  label: string;
  /** Turn start (epoch ms); enables the live elapsed timer next to the label. */
  startedAtMs?: number;
}) {
  return (
    <div className="mb-2 flex items-center gap-2 text-xs text-ink-dim">
      {/* Project logo instead of animated dots: while thinking, the
          terracotta highlight rotates through the four dots. */}
      <MatrixLogoIcon animated className="h-5 w-5 shrink-0 text-ink-dim" aria-hidden />
      <span className="shimmer-text">{label}</span>
      <LiveDuration
        running
        startedAtMs={startedAtMs}
        className="font-mono text-[10.5px] tabular-nums text-ink-dim/80"
      />
    </div>
  );
}

export function CollapsibleUserText({ text }: { text: string }) {
  const [expanded, setExpanded] = useState(false);
  const long = text.length > 800 || text.split("\n").length > 12;
  return (
    <>
      <div className={cn("relative", long && !expanded && "max-h-64 overflow-hidden")}>
        {text}
        {long && !expanded && (
          <div className="pointer-events-none absolute inset-x-0 bottom-0 h-12 bg-gradient-to-t from-surface-hover to-transparent" />
        )}
      </div>
      {long && (
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="mt-1.5 text-xs font-medium text-ink-dim hover:text-ink cursor-pointer"
        >
          {expanded ? "收起" : "展开全部"}
        </button>
      )}
    </>
  );
}

export function IconActionButton({
  label,
  disabled,
  onClick,
  children,
}: {
  label: string;
  disabled?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      aria-label={label}
      className={cn(
        "group/btn relative inline-flex h-6 w-6 items-center justify-center rounded-md text-ink-dim transition-colors",
        disabled
          ? "cursor-not-allowed opacity-40"
          : "cursor-pointer hover:bg-surface-hover hover:text-ink",
      )}
    >
      {children}
      <span className="pointer-events-none absolute -top-7 left-1/2 z-20 -translate-x-1/2 whitespace-nowrap rounded-md border border-border bg-surface px-1.5 py-0.5 font-sans text-[11px] text-ink shadow-md opacity-0 transition-opacity group-hover/btn:opacity-100">
        {label}
      </span>
    </button>
  );
}

export function CopyButton({
  text,
  onCopy,
}: {
  text: string;
  /** Host hook (e.g. WKWebView native clipboard). Falls back to the Web Clipboard API. */
  onCopy?: (text: string) => void;
}) {
  const [copied, setCopied] = useState(false);
  const resetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (resetTimerRef.current) clearTimeout(resetTimerRef.current);
    };
  }, []);

  const handleCopy = async () => {
    try {
      if (onCopy) {
        onCopy(text);
      } else {
        await navigator.clipboard.writeText(text);
      }
      setCopied(true);
      if (resetTimerRef.current) clearTimeout(resetTimerRef.current);
      resetTimerRef.current = setTimeout(() => {
        resetTimerRef.current = null;
        setCopied(false);
      }, 1600);
    } catch {}
  };

  return (
    <IconActionButton label={copied ? "已复制" : "复制"} onClick={() => void handleCopy()}>
      {copied ? (
        <CheckIcon className="h-3.5 w-3.5 text-sage" />
      ) : (
        <CopyIcon className="h-3.5 w-3.5" />
      )}
    </IconActionButton>
  );
}

// ---------------------------------------------------------------------------
// Reasoning
// ---------------------------------------------------------------------------

export function ReasoningBlock({
  text,
  streaming,
  elapsedSec,
  startedAtMs,
  copy,
}: {
  text: string;
  streaming: boolean;
  elapsedSec: string;
  /** Turn start (epoch ms); drives the live timer while thinking. */
  startedAtMs?: number;
  /** Host clipboard hook (native bridge in the WebView render bundle). */
  copy?: (text: string) => void;
}) {
  const [open, setOpen] = useState(false);
  // Reasoning stays collapsed by default (a quiet inline capsule); the user
  // opts in to the full chain of thought. While streaming, the capsule shows
  // a live timer plus a one-line preview of the latest thought.
  const expanded = open;
  const tail = streaming && !expanded ? reasoningTail(text) : "";
  const charCount = text.trim().replace(/\s+/g, "").length;
  const trimmed = text.trim();

  return (
    <div className="mb-3.5">
      {/* Inline capsule trigger — lighter than a full-width card so long
          reasoning chains never visually compete with the answer itself. */}
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={expanded}
          title={expanded ? "收起思考过程" : "展开思考过程"}
          className={cn(
            "inline-flex items-center gap-2 rounded-full border px-3 py-1 text-xs transition-colors cursor-pointer",
            streaming
              ? "border-terracotta/40 bg-terracotta/[0.06]"
              : "border-border/80 bg-surface/60 hover:border-border-strong hover:bg-surface-hover/80",
          )}
        >
          {streaming && (
            <MatrixLogoIcon animated className="h-4.5 w-4.5 shrink-0 text-ink-muted" aria-hidden />
          )}
          <span
            className={cn(
              "font-medium",
              streaming ? "shimmer-text text-ink-muted" : "text-ink-dim",
            )}
          >
            {streaming ? "正在思考" : elapsedSec ? `已思考 ${elapsedSec}` : "思考过程"}
          </span>
          {streaming && (
            <LiveDuration
              running
              startedAtMs={startedAtMs}
              className="font-mono text-[10.5px] tabular-nums text-ink-dim/90"
            />
          )}
          <ChevronIcon
            className={cn(
              "h-3 w-3 shrink-0 text-ink-dim/70 transition-transform duration-200",
              expanded && "rotate-180",
            )}
          />
        </button>
        {!expanded && !streaming && charCount > 0 && (
          <span className="font-mono text-[10.5px] text-ink-dim/60">
            {charCount.toLocaleString()} 字
          </span>
        )}
      </div>

      {/* Live preview of the latest thought while streaming (collapsed). */}
      {tail && (
        <p className="mt-1.5 line-clamp-2 pl-1 text-xs italic leading-5 text-ink-dim/85">{tail}</p>
      )}

      {/* Expanded body: a quiet, quoted margin note. */}
      {expanded && trimmed.length > 0 && (
        <div className="reasoning-reveal mt-2.5 pl-1">
          <div className="max-h-72 overflow-y-auto overscroll-contain rounded-xl border-l-2 border-terracotta/25 bg-sidebar/35 py-2.5 pl-3.5 pr-3">
            <ReasoningMarkdown text={trimmed} />
          </div>
          <div className="mt-1.5 flex items-center gap-1.5">
            <span className="font-mono text-[10.5px] text-ink-dim/70">
              {charCount.toLocaleString()} 字{elapsedSec ? ` · ${elapsedSec}` : ""}
            </span>
            <CopyButton text={trimmed} onCopy={copy} />
          </div>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Tool calls
// ---------------------------------------------------------------------------

export function ToolCallRow({
  tool,
  toolLabel,
}: {
  tool: ToolLike;
  /** Host label formatter (web passes friendlyToolLabel; native falls back). */
  toolLabel?: (name: string) => string;
}) {
  const [expanded, setExpanded] = useState(false);
  const dot =
    tool.status === "running"
      ? "bg-amber animate-pulse"
      : tool.status === "error" || tool.status === "failed"
        ? "bg-crimson"
        : "bg-sage";
  const label = toolLabel ? toolLabel(displayToolName(tool)) : displayToolName(tool);

  const running = tool.status === "running";
  const duration =
    tool.startedAtMs && tool.completedAtMs && !running
      ? formatDuration(tool.completedAtMs - tool.startedAtMs)
      : "";
  const preview =
    toolArgPreview(tool.args) ||
    (tool.result !== undefined ? (extractImageResult(tool.result)?.summary ?? "") : "");
  const image = tool.result !== undefined ? extractImageResult(tool.result) : null;

  return (
    <div className="mb-2 overflow-hidden rounded-xl border border-border/70 bg-sidebar/50 font-mono text-xs">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        aria-expanded={expanded}
        className="flex w-full items-center justify-between gap-2 px-3 py-1.5 text-left hover:bg-surface-hover/50 cursor-pointer"
      >
        <span className="flex min-w-0 items-center gap-2">
          <span className={cn("h-1.5 w-1.5 shrink-0 rounded-full", dot)} />
          <TerminalIcon className="h-3.5 w-3.5 shrink-0 text-ink-dim" />
          <span className="shrink-0 font-medium text-ink">{label}</span>
          {preview && <span className="truncate text-ink-dim">{preview}</span>}
        </span>
        <span className="flex shrink-0 items-center gap-1.5 text-[11px] text-ink-dim">
          {running ? (
            <>
              <span className="text-ink-dim/70">执行中</span>
              <LiveDuration
                running
                startedAtMs={tool.startedAtMs}
                className="font-mono tabular-nums text-ink-muted"
              />
            </>
          ) : (
            duration
          )}
        </span>
      </button>
      {expanded && (
        <div className="space-y-1.5 border-t border-border/60 px-3 py-2 text-[11px] text-ink-muted">
          <div className="text-[10px] uppercase tracking-wide text-ink-dim">参数</div>
          <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-canvas p-2 text-[11px] text-ink-muted">
            {JSON.stringify(tool.args ?? {}, null, 2)}
          </pre>
          {image && (
            <a
              href={image.dataUrl}
              target="_blank"
              rel="noreferrer"
              className="block overflow-hidden rounded-lg border border-border/60"
            >
              <img
                src={image.dataUrl}
                alt={image.summary}
                className="max-h-96 w-full object-contain"
              />
            </a>
          )}
          {tool.result !== undefined && (
            <>
              <div className="text-[10px] uppercase tracking-wide text-ink-dim">结果</div>
              <pre
                className={cn(
                  "max-h-56 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-canvas p-2 text-[11px]",
                  tool.status === "error" || tool.status === "failed"
                    ? "text-crimson"
                    : "text-ink-muted",
                )}
              >
                {formatToolResult(tool.result)}
              </pre>
            </>
          )}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Antigravity-style activity fold
// ---------------------------------------------------------------------------

/**
 * Antigravity-style "Worked for …" fold: groups adjacent reasoning/tool steps
 * into one collapsible activity block while keeping text answers visible.
 */
export function ActivityGroup({
  parts,
  active,
  elapsedSec,
  startedAtMs,
  toolLabel,
  phase,
  phaseStartedAt,
  activeToolName,
}: {
  parts: ActivityPart[];
  active: boolean;
  elapsedSec: string;
  /** Turn start (epoch ms); fallback timer origin when tools carry none. */
  startedAtMs?: number;
  toolLabel?: (name: string) => string;
  /** Server-reported phase of the in-flight turn (older servers omit it). */
  phase?: RunPhase;
  /** Start of the current phase, for an accurate live timer. */
  phaseStartedAt?: string;
  /** Canonical running tool name while phase === "tool_running". */
  activeToolName?: string;
}) {
  const [open, setOpen] = useState(false);
  const expanded = open;
  const summary = summarizeActivity(parts);
  const reasoningParts = parts.filter(
    (part): part is Extract<ActivityPart, { kind: "reasoning" }> =>
      part.kind === "reasoning" && part.text.trim().length > 0,
  );
  const toolParts = parts.filter(
    (part): part is Extract<ActivityPart, { kind: "tool" }> => part.kind === "tool",
  );
  const Header = toolParts.length ? "button" : "div";
  const runningTool = [...toolParts].reverse().find((part) => part.status === "running");
  const duration =
    summary.startedAtMs !== undefined && summary.completedAtMs !== undefined
      ? `${Math.max(0.1, (summary.completedAtMs - summary.startedAtMs) / 1000).toFixed(1)}s`
      : elapsedSec;
  const thinking = active && phase === "thinking";
  const label = thinking
    ? "正在思考"
    : active
      ? "正在执行"
      : duration
        ? `已工作 ${duration}`
        : "执行过程";
  const liveStart = summary.startedAtMs ?? startedAtMs;
  const phaseStartedAtMs = phaseStartedAt ? Date.parse(phaseStartedAt) : Number.NaN;
  // While a phase is active, measure from that phase's start so a second
  // inference round never looks like the previous tool has been running forever.
  const activeStartMs = active && Number.isFinite(phaseStartedAtMs) ? phaseStartedAtMs : liveStart;
  const lastPart = parts[parts.length - 1];
  const activeTool = runningTool ?? (lastPart?.kind === "tool" ? lastPart : undefined);
  const activeToolLabel = activeTool
    ? `${toolLabel ? toolLabel(displayToolName(activeTool)) : displayToolName(activeTool)} ${toolArgPreview(activeTool.args)}`.trim()
    : activeToolName
      ? toolLabel
        ? toolLabel(activeToolName)
        : activeToolName
      : "";
  const currentStep = active
    ? thinking
      ? ""
      : phase === "tool_running"
        ? activeToolLabel
        : phase === "answering"
          ? ""
          : lastPart?.kind === "reasoning"
            ? `思考：${reasoningTail(lastPart.text)}`
            : activeToolLabel
    : "";
  const meta = [
    summary.toolCount > 0 ? `${summary.toolCount} 次工具调用` : "",
    summary.reasoningCount > 0 ? `${summary.reasoningCount} 段思考` : "",
  ]
    .filter(Boolean)
    .join(" · ");
  const dot = summary.hasError
    ? "bg-crimson"
    : summary.running || active
      ? "bg-amber animate-pulse"
      : "bg-sage";
  const showLive = active && phase !== "answering";

  return (
    <div
      className={cn(
        "mb-3 overflow-hidden rounded-2xl border bg-sidebar/45",
        summary.hasError ? "border-crimson/40" : active ? "border-amber/35" : "border-border/70",
      )}
    >
      <Header
        {...(toolParts.length
          ? {
              type: "button" as const,
              onClick: () => setOpen((v) => !v),
              "aria-expanded": expanded,
            }
          : {})}
        className={cn(
          "flex w-full items-center gap-2 px-3.5 py-2 text-left text-xs text-ink-dim",
          toolParts.length > 0 && "transition-colors hover:text-ink-muted cursor-pointer",
        )}
      >
        {toolParts.length > 0 && (
          <ChevronIcon
            className={cn(
              "h-3 w-3 shrink-0 transition-transform duration-150",
              expanded && "rotate-90",
            )}
          />
        )}
        <span className={cn("h-1.5 w-1.5 shrink-0 rounded-full", dot)} />
        <span className={cn("shrink-0 font-medium text-ink-muted", active && "shimmer-text")}>
          {label}
        </span>
        {showLive && (
          <LiveDuration
            running
            startedAtMs={activeStartMs}
            className="shrink-0 font-mono text-[10.5px] tabular-nums text-ink-dim"
          />
        )}
        {meta && (
          <span className="ml-auto shrink-0 font-mono text-[10.5px] text-ink-dim">{meta}</span>
        )}
      </Header>
      {currentStep && (
        <div className="px-3.5 pb-2 pl-9 font-mono text-[11px] leading-5 text-ink-dim">
          <span className="line-clamp-2">{currentStep}</span>
        </div>
      )}
      {/* Reasoning is rendered directly in the transcript instead of hiding
          the chain of thought behind the tool-call fold. */}
      {reasoningParts.length > 0 && (
        <div className="border-t border-border/50 px-3.5 py-3 pl-9">
          <div className="space-y-2 border-l-2 border-border/70 pl-3">
            {reasoningParts.map((part) => (
              <div
                key={part.partId}
                className="max-h-72 overflow-y-auto overscroll-contain rounded-xl border-l-2 border-terracotta/25 bg-sidebar/35 px-3.5 py-2.5"
              >
                <div className="mb-1 flex items-center gap-1.5 text-[10.5px] font-medium tracking-wide text-ink-dim/75">
                  思考过程
                </div>
                <ReasoningMarkdown text={part.text.trim()} />
              </div>
            ))}
          </div>
        </div>
      )}
      {expanded && toolParts.length > 0 && (
        <div className="border-t border-border/50 px-3.5 py-3 pl-9">
          <div className="space-y-2 border-l-2 border-border/70 pl-3">
            {toolParts.map((part) => (
              <ToolCallRow key={part.callId} tool={part} toolLabel={toolLabel} />
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
