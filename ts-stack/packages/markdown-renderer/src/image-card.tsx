import { useEffect, useState } from "react";
import { cn, extractImageResult, formatDuration, formatToolResult, type ToolLike } from "./components.tsx";
import { DownloadIcon, ExpandIcon, ImageIcon, SparkIcon, XIcon } from "./icons.tsx";

export function isImageTool(tool: Pick<ToolLike, "toolName">): boolean {
  const name = tool.toolName?.toLowerCase() ?? "";
  return name === "image.generate" || name === "image.edit";
}

function imageDimensions(tool: ToolLike): { width: number; height: number } {
  const width = Number(tool.args?.width) || 0;
  const height = Number(tool.args?.height) || 0;
  return { width, height };
}

function imageFileName(tool: ToolLike, dataUrl: string): string {
  const result = extractImageResult(tool.result);
  const extension = result?.path?.match(/\.(png|jpe?g|webp|gif)$/i)?.[0];
  const mimeExtension = dataUrl.startsWith("data:image/jpeg")
    ? ".jpg"
    : dataUrl.startsWith("data:image/webp")
      ? ".webp"
      : dataUrl.startsWith("data:image/gif")
        ? ".gif"
        : ".png";
  const id = tool.callId?.replace(/[^a-zA-Z0-9_-]/g, "-").slice(-48) || "image";
  return `matrix-${id}${extension?.toLowerCase() ?? mimeExtension}`;
}

/** A first-class preview for image.generate / image.edit results. */
export function ImageGenerationCard({ tool }: { tool: ToolLike }) {
  const image = tool.result !== undefined ? extractImageResult(tool.result) : null;
  const editing = tool.toolName?.toLowerCase() === "image.edit";
  const running = tool.status === "running";
  const failed = tool.status === "error" || tool.status === "failed";
  const [loaded, setLoaded] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const argsDimensions = imageDimensions(tool);
  const width = image?.width || argsDimensions.width;
  const height = image?.height || argsDimensions.height;
  const prompt = typeof tool.args?.prompt === "string" ? tool.args.prompt.trim() : "";
  const duration =
    tool.startedAtMs && tool.completedAtMs
      ? formatDuration(tool.completedAtMs - tool.startedAtMs)
      : "";

  useEffect(() => {
    setLoaded(false);
    setLoadFailed(false);
  }, [image?.dataUrl]);

  useEffect(() => {
    if (!fullscreen) return;
    const previousOverflow = document.body.style.overflow;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setFullscreen(false);
    };
    document.body.style.overflow = "hidden";
    window.addEventListener("keydown", closeOnEscape);
    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener("keydown", closeOnEscape);
    };
  }, [fullscreen]);

  const title = running
    ? editing
      ? "正在编辑图片"
      : "正在生成图片"
    : failed
      ? editing
        ? "图片编辑失败"
        : "图片生成失败"
      : editing
        ? "已编辑图片"
        : "已生成图片";

  return (
    <figure
      className={cn(
        "mb-4 overflow-hidden rounded-2xl border bg-surface/75 shadow-[0_8px_30px_rgba(30,29,26,0.04)]",
        failed ? "border-crimson/35" : running ? "border-terracotta/30" : "border-border/80",
      )}
    >
      <div className="flex items-center gap-2.5 px-3.5 py-2.5">
        <span
          className={cn(
            "flex h-7 w-7 shrink-0 items-center justify-center rounded-lg",
            failed ? "bg-crimson/10 text-crimson" : "bg-terracotta/10 text-terracotta",
          )}
        >
          {running ? <SparkIcon className="h-3.5 w-3.5 animate-pulse" /> : <ImageIcon className="h-3.5 w-3.5" />}
        </span>
        <div className="min-w-0 flex-1">
          <figcaption className={cn("text-[13px] font-medium text-ink", running && "shimmer-text")}>
            {title}
          </figcaption>
          {(width > 0 || duration) && (
            <div className="mt-0.5 font-mono text-[10.5px] text-ink-dim">
              {[width > 0 && height > 0 ? `${width} × ${height}` : "", duration].filter(Boolean).join(" · ")}
            </div>
          )}
        </div>
        {image && !loadFailed && (
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              onClick={() => setFullscreen(true)}
              className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg px-2.5 text-xs text-ink-muted transition-colors hover:bg-surface-hover hover:text-ink"
              aria-label="全屏查看图片"
            >
              <ExpandIcon className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">查看</span>
            </button>
            <a
              href={image.dataUrl}
              download={imageFileName(tool, image.dataUrl)}
              className="inline-flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-xs text-ink-muted transition-colors hover:bg-surface-hover hover:text-ink"
              aria-label="下载图片"
            >
              <DownloadIcon className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">下载</span>
            </a>
          </div>
        )}
      </div>

      {running && !image ? (
        <div
          className="image-generation-placeholder relative mx-3 mb-3 overflow-hidden rounded-xl border border-border/50 bg-sidebar"
          style={{ aspectRatio: width > 0 && height > 0 ? `${width} / ${height}` : "4 / 3" }}
          role="status"
          aria-label={title}
        >
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 text-ink-dim">
            <ImageIcon className="h-7 w-7 opacity-60" />
            <span className="text-xs">正在绘制，请稍候…</span>
          </div>
        </div>
      ) : image && !loadFailed ? (
        <button
          type="button"
          onClick={() => setFullscreen(true)}
          className="group/image relative block w-full cursor-zoom-in overflow-hidden border-y border-border/50 bg-sidebar/60 text-left"
          aria-label="放大查看生成的图片"
        >
          <img
            src={image.dataUrl}
            alt={prompt || title}
            width={width || undefined}
            height={height || undefined}
            onLoad={() => setLoaded(true)}
            onError={() => setLoadFailed(true)}
            className={cn(
              "max-h-[70vh] min-h-40 w-full object-contain transition-opacity duration-500",
              loaded ? "opacity-100" : "opacity-0",
            )}
          />
          {!loaded && <div className="absolute inset-0 min-h-40 animate-pulse bg-surface-hover" />}
          <span className="pointer-events-none absolute right-3 bottom-3 flex h-8 w-8 items-center justify-center rounded-full border border-white/20 bg-black/45 text-white opacity-0 shadow-lg backdrop-blur-sm transition-opacity group-hover/image:opacity-100 group-focus-visible:opacity-100">
            <ExpandIcon className="h-4 w-4" />
          </span>
        </button>
      ) : (
        <div className="mx-3 mb-3 rounded-xl border border-crimson/25 bg-crimson/[0.04] px-3.5 py-3 text-xs leading-relaxed text-crimson">
          {loadFailed ? "图片加载失败，请尝试重新生成。" : formatToolResult(tool.result) || "未能生成图片，请调整描述后重试。"}
        </div>
      )}

      {fullscreen && image && (
        <div
          className="fixed inset-0 z-[100] flex items-center justify-center bg-black/85 p-4 backdrop-blur-sm sm:p-8"
          role="dialog"
          aria-modal="true"
          aria-label="图片全屏预览"
          onClick={() => setFullscreen(false)}
        >
          <button
            type="button"
            autoFocus
            onClick={() => setFullscreen(false)}
            className="absolute top-4 right-4 z-10 flex h-10 w-10 cursor-pointer items-center justify-center rounded-full bg-white/10 text-white transition-colors hover:bg-white/20"
            aria-label="关闭全屏预览"
          >
            <XIcon className="h-5 w-5" />
          </button>
          <img
            src={image.dataUrl}
            alt={prompt || title}
            onClick={(event) => event.stopPropagation()}
            className="max-h-full max-w-full cursor-default object-contain shadow-2xl"
          />
          <a
            href={image.dataUrl}
            download={imageFileName(tool, image.dataUrl)}
            onClick={(event) => event.stopPropagation()}
            className="absolute right-4 bottom-4 inline-flex h-10 items-center gap-2 rounded-full bg-white/10 px-4 text-sm text-white transition-colors hover:bg-white/20"
          >
            <DownloadIcon className="h-4 w-4" />
            下载图片
          </a>
        </div>
      )}
    </figure>
  );
}
