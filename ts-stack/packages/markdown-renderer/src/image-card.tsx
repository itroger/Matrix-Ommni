import { useEffect, useState } from "react";
import {
  cn,
  extractImageResult,
  formatDuration,
  formatToolResult,
  type ToolLike,
} from "./components.tsx";
import { DownloadIcon, ExpandIcon, ImageIcon, MatrixLogoIcon, XIcon } from "./icons.tsx";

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
  const imageDataUrl = image?.dataUrl;
  const [loadedSrc, setLoadedSrc] = useState<string | null>(null);
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const loaded = imageDataUrl !== undefined && loadedSrc === imageDataUrl;
  const loadFailed = imageDataUrl !== undefined && failedSrc === imageDataUrl;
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
    <figure className="mb-4">
      {/* Header only appears once the turn is no longer running: while
          generating, the placeholder card below is the sole affordance. */}
      {!running && (failed || !image || loadFailed) && (
        <div className="mb-2 flex items-center gap-2.5">
          <span
            className={cn(
              "flex h-7 w-7 shrink-0 items-center justify-center rounded-lg",
              failed ? "bg-crimson/10 text-crimson" : "bg-terracotta/10 text-terracotta",
            )}
          >
            <ImageIcon className="h-3.5 w-3.5" />
          </span>
          <div className="min-w-0 flex-1">
            <figcaption className="text-[13px] font-medium text-ink">{title}</figcaption>
            {(width > 0 || duration) && (
              <div className="mt-0.5 font-mono text-[10.5px] text-ink-dim">
                {[width > 0 && height > 0 ? `${width} × ${height}` : "", duration]
                  .filter(Boolean)
                  .join(" · ")}
              </div>
            )}
          </div>
        </div>
      )}

      {running && !image ? (
        <div
          className="image-generation-placeholder relative mx-3 mb-3 overflow-hidden rounded-xl border border-border/50 bg-sidebar"
          style={{ aspectRatio: width > 0 && height > 0 ? `${width} / ${height}` : "4 / 3" }}
          role="status"
          aria-label={title}
        >
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 text-ink-dim">
            <MatrixLogoIcon animated className="h-8 w-8" aria-hidden />
            <span className="text-xs">正在绘制，请稍候…</span>
          </div>
        </div>
      ) : image && !loadFailed ? (
        <div className="group relative overflow-hidden rounded-xl">
          <div className="absolute top-3 right-3 z-10 flex items-center gap-1.5 opacity-0 transition-opacity duration-200 group-hover:opacity-100 focus-within:opacity-100">
            <button
              type="button"
              onClick={() => setFullscreen(true)}
              className="inline-flex h-9 cursor-pointer items-center gap-1.5 rounded-full border border-white/20 bg-black/45 px-3 text-xs text-white shadow-lg backdrop-blur-md transition-colors hover:bg-black/65"
              aria-label="全屏查看图片"
            >
              <ExpandIcon className="h-3.5 w-3.5" />
              查看
            </button>
            <a
              href={image.fullUrl}
              download={imageFileName(tool, image.fullUrl)}
              className="inline-flex h-9 items-center gap-1.5 rounded-full border border-white/20 bg-black/45 px-3 text-xs text-white shadow-lg backdrop-blur-md transition-colors hover:bg-black/65"
              aria-label="下载图片"
            >
              <DownloadIcon className="h-3.5 w-3.5" />
              下载
            </a>
          </div>
          <button
            type="button"
            onClick={() => setFullscreen(true)}
            className="relative block w-full cursor-zoom-in bg-transparent text-left"
            aria-label="放大查看生成的图片"
          >
            <img
              src={image.dataUrl}
              alt={prompt || title}
              loading="lazy"
              width={width || undefined}
              height={height || undefined}
              onLoad={() => setLoadedSrc(imageDataUrl ?? null)}
              onError={() => setFailedSrc(imageDataUrl ?? null)}
              className={cn(
                "block h-auto w-full transition-opacity duration-500",
                loaded ? "opacity-100" : "opacity-0",
              )}
            />
            {!loaded && (
              <div className="absolute inset-0 min-h-40 animate-pulse bg-surface-hover" />
            )}
          </button>
        </div>
      ) : (
        <div className="rounded-xl border border-crimson/25 bg-crimson/[0.04] px-3.5 py-3 text-xs leading-relaxed text-crimson">
          {loadFailed
            ? "图片加载失败，请尝试重新生成。"
            : formatToolResult(tool.result) || "未能生成图片，请调整描述后重试。"}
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
            src={image.fullUrl}
            alt={prompt || title}
            onClick={(event) => event.stopPropagation()}
            className="max-h-full max-w-full cursor-default object-contain shadow-2xl"
          />
          <a
            href={image.fullUrl}
            download={imageFileName(tool, image.fullUrl)}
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
