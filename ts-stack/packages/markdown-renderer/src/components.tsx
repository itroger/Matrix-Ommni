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
import {
  CheckIcon,
  ChevronIcon,
  CopyIcon,
  FileIcon,
  MatrixLogoIcon,
  PencilIcon,
  SearchIcon,
  TerminalIcon,
} from "./icons.tsx";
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
  /** ISO timestamps carried by persisted transcript parts. */
  startedAt?: string;
  completedAt?: string;
}

function toolStartedAtMs(tool: ToolLike): number | undefined {
  if (tool.startedAtMs !== undefined) return tool.startedAtMs;
  if (!tool.startedAt) return undefined;
  const parsed = Date.parse(tool.startedAt);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function toolCompletedAtMs(tool: ToolLike): number | undefined {
  if (tool.completedAtMs !== undefined) return tool.completedAtMs;
  if (!tool.completedAt) return undefined;
  const parsed = Date.parse(tool.completedAt);
  return Number.isFinite(parsed) ? parsed : undefined;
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
    <div className="my-3">
      {/* Codex-style trace line: a quiet single row with a leading chevron,
          no pill border, so reasoning stays secondary to the answer. */}
      <div className="flex items-center gap-1.5">
        <div
          onClick={() => setOpen((v) => !v)}
          aria-expanded={expanded}
          title={expanded ? "收起思考过程" : "展开思考过程"}
          className="inline-flex items-center gap-2 text-xs text-ink-dim/75 transition-colors hover:text-ink-muted cursor-pointer"
        >
          <ChevronIcon
            className={cn(
              "h-3 w-3 shrink-0 text-current/70 transition-transform duration-150",
              expanded && "rotate-90",
            )}
          />
          {streaming && (
            <MatrixLogoIcon animated className="h-4 w-4 shrink-0 text-current" aria-hidden />
          )}
          <span
            className={cn(
              "font-medium",
              streaming ? "shimmer-text text-ink-muted" : "text-current",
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
        </div>
        {!expanded && !streaming && charCount > 0 && (
          <span className="font-mono text-[10.5px] text-ink-dim/60">
            {charCount.toLocaleString()} 字
          </span>
        )}
      </div>

      {/* Live preview of the latest thought while streaming (collapsed). */}
      {tail && (
        <p className="mt-1 line-clamp-2 pl-1.5 text-xs italic leading-5 text-ink-dim/85">{tail}</p>
      )}

      {/* Expanded body: indented behind a thin rule, like a Codex trace detail. */}
      {expanded && trimmed.length > 0 && (
        <div className="reasoning-reveal ml-[13px] mt-1 border-l border-border/70 pl-3.5 pr-1">
          <div className="max-h-72 overflow-y-auto overscroll-contain">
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

function toolKindIcon(name: string): "file" | "search" | "edit" | "terminal" {
  const key = name.toLowerCase();
  if (/(grep|glob|search|find|list|ls)/.test(key)) return "search";
  if (/(edit|write|patch)/.test(key)) return "edit";
  if (/(read|view|cat|file)/.test(key)) return "file";
  return "terminal";
}

/**
 * Codex-style trace line for a single tool call: chevron + kind icon + action
 * label + argument preview + duration, expanding into an indented detail block.
 */
export function ToolCallRow({
  tool,
  toolLabel,
}: {
  tool: ToolLike;
  /** Host label formatter (web passes friendlyToolLabel; native falls back). */
  toolLabel?: (name: string) => string;
}) {
  const [expanded, setExpanded] = useState(false);
  const running = tool.status === "running";
  const failed = tool.status === "error" || tool.status === "failed";
  const statusColor = running ? "text-amber" : failed ? "text-crimson" : "text-current";
  const label = toolLabel ? toolLabel(displayToolName(tool)) : displayToolName(tool);
  const kind = toolKindIcon(displayToolName(tool));
  const ToolIcon =
    kind === "file"
      ? FileIcon
      : kind === "search"
        ? SearchIcon
        : kind === "edit"
          ? PencilIcon
          : TerminalIcon;
  const startedAtMs = toolStartedAtMs(tool);
  const completedAtMs = toolCompletedAtMs(tool);

  const duration =
    startedAtMs && completedAtMs && !running ? formatDuration(completedAtMs - startedAtMs) : "";
  const preview =
    toolArgPreview(tool.args) ||
    (tool.result !== undefined ? (extractImageResult(tool.result)?.summary ?? "") : "");
  const image = tool.result !== undefined ? extractImageResult(tool.result) : null;
  const args = tool.args ?? {};
  const hasArgs = Object.keys(args).length > 0;

  return (
    <div className="min-w-0">
      <div
        onClick={() => setExpanded((v) => !v)}
        aria-expanded={expanded}
        className={cn(
          "flex w-full items-center gap-2 text-left text-xs transition-colors cursor-pointer",
          failed ? "text-crimson/75 hover:text-crimson" : "text-ink-dim/75 hover:text-ink-muted",
        )}
      >
        <ChevronIcon
          className={cn(
            "h-3 w-3 shrink-0 text-current/70 transition-transform duration-150",
            expanded && "rotate-90",
          )}
        />
        <ToolIcon className={cn("h-3.5 w-3.5 shrink-0", statusColor)} aria-hidden />
        <span
          className={cn(
            "shrink-0 font-medium",
            running ? "shimmer-text text-ink-muted" : "text-current",
          )}
        >
          {label}
        </span>
        {preview && (
          <span className="min-w-0 truncate font-mono text-[11px] text-current/80">{preview}</span>
        )}
        <span className="ml-auto flex shrink-0 items-center gap-1.5 font-mono text-[10.5px] text-current/80">
          {running ? (
            <>
              <span className="font-sans text-current/70">执行中</span>
              <LiveDuration running startedAtMs={startedAtMs} className="tabular-nums" />
            </>
          ) : (
            duration
          )}
        </span>
      </div>
      {expanded && (
        <div className="ml-[13px] mt-0.5 space-y-2 border-l border-border/70 py-0.5 pl-3.5 pr-1 text-[11px] text-ink-muted">
          {hasArgs && (
            <div>
              <div className="mb-1 text-[10px] font-medium tracking-wide text-ink-dim/80">参数</div>
              <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-border/60 bg-canvas/70 p-2 font-mono text-[11px] text-ink-muted">
                {JSON.stringify(args, null, 2)}
              </pre>
            </div>
          )}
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
            <div>
              <div className="mb-1 text-[10px] font-medium tracking-wide text-ink-dim/80">结果</div>
              <pre
                className={cn(
                  "max-h-56 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-border/60 bg-canvas/70 p-2 font-mono text-[11px]",
                  failed ? "text-crimson" : "text-ink-muted",
                )}
              >
                {formatToolResult(tool.result)}
              </pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Codex-style activity trace
// ---------------------------------------------------------------------------

/**
 * Codex-style trace fold: a quiet summary line with reasoning steps and tool
 * calls collapsed together behind the group's own disclosure.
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
  const canCollapse = toolParts.length > 0 || reasoningParts.length > 0;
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
            ? ""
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
    <div className="mb-3 min-w-0 text-xs">
      <div
        {...(canCollapse
          ? {
              onClick: () => setOpen((v) => !v),
              "aria-expanded": expanded,
            }
          : {})}
        className={cn(
          "flex w-full items-center gap-2 text-left text-xs text-ink-dim/75",
          canCollapse && "transition-colors hover:text-ink-muted cursor-pointer",
          summary.hasError && "text-crimson/75 hover:text-crimson",
        )}
      >
        {canCollapse && (
          <ChevronIcon
            className={cn(
              "h-3 w-3 shrink-0 text-current/70 transition-transform duration-150",
              expanded && "rotate-90",
            )}
          />
        )}
        <span className={cn("h-1.5 w-1.5 shrink-0 rounded-full", dot)} />
        <span
          className={cn(
            "shrink-0 font-medium text-current",
            active && "shimmer-text text-ink-muted",
          )}
        >
          {label}
        </span>
        {showLive && (
          <LiveDuration
            running
            startedAtMs={activeStartMs}
            className="shrink-0 font-mono text-[10.5px] tabular-nums text-current/80"
          />
        )}
        {meta && (
          <span className="ml-auto shrink-0 font-mono text-[10.5px] text-current/70">{meta}</span>
        )}
      </div>
      {currentStep && (
        <div className="mt-0.5 pl-8 pr-2 font-mono text-[11px] leading-5 text-ink-dim">
          <span className="line-clamp-2">{currentStep}</span>
        </div>
      )}
      {/* Chain of thought lives inside the "已工作" fold: collapsed with the
          group, revealed as indented trace notes when expanded. */}
      {expanded && reasoningParts.length > 0 && (
        <div className="ml-1.5 mt-3 space-y-3 border-l border-border/70 pl-3.5">
          {reasoningParts.map((part) => (
            <div key={part.partId} className="min-w-0">
              <div className="mb-1 flex items-center gap-1.5 text-[10.5px] font-medium tracking-wide text-ink-dim/75">
                <MatrixLogoIcon className="h-3.5 w-3.5 shrink-0 text-ink-dim/70" aria-hidden />
                思考过程
              </div>
              <div className="max-h-72 overflow-y-auto overscroll-contain pr-1">
                <ReasoningMarkdown text={part.text.trim()} />
              </div>
            </div>
          ))}
        </div>
      )}
      {expanded && toolParts.length > 0 && (
        <div className="ml-1.5 mt-1 space-y-0.5 border-l border-border/70 pl-1.5">
          {toolParts.map((part) => (
            <ToolCallRow key={part.callId} tool={part} toolLabel={toolLabel} />
          ))}
        </div>
      )}
    </div>
  );
}
