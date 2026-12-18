import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { extname, join, resolve } from "node:path";
import { expandUserPath } from "@matrix-agent/core-infra";
import type { Hono } from "hono";

const SAFE_ASSET_ID = /^[A-Za-z0-9_.-]+\.(png|jpe?g|webp|gif)$/i;

const MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

export interface AssetRoutesDeps {
  /** Override managed image storage directory (defaults to MLX_IMAGE_OUTPUT_DIR or ~/Library/Application Support/matrix-agent/images). */
  assetsDir?: string;
}

export function resolveManagedAssetsDir(explicitDir?: string): string {
  const configured =
    explicitDir?.trim() ||
    process.env.MLX_IMAGE_OUTPUT_DIR?.trim() ||
    join(homedir(), "Library", "Application Support", "matrix-agent", "images");
  return resolve(expandUserPath(configured));
}

function resolveSafeAssetPath(baseDir: string, assetId: string, subdir?: string): string | null {
  if (
    !SAFE_ASSET_ID.test(assetId) ||
    assetId.includes("..") ||
    assetId.includes("/") ||
    assetId.includes("\\")
  ) {
    return null;
  }
  const targetDir = subdir ? resolve(baseDir, subdir) : baseDir;
  const candidate = resolve(targetDir, assetId);
  if (!candidate.startsWith(`${targetDir}/`)) return null;
  return candidate;
}

function contentTypeFor(assetId: string): string {
  return MIME_BY_EXT[extname(assetId).toLowerCase()] ?? "application/octet-stream";
}

/**
 * Serves managed local image assets (full resolution + thumbnails) under
 * `{MASTRA_API_PREFIX}/matrix/assets/:assetId`.
 *
 * Security invariants:
 * - Strictly confined to the managed assets directory (never arbitrary host files).
 * - Rejects path traversal, subdirectories, and unsupported extensions.
 * - Protected by the server's Host, Origin, and Bearer auth middleware.
 */
export function registerAssetRoutes(app: Hono, basePath: string, deps: AssetRoutesDeps = {}): void {
  const assetsDir = resolveManagedAssetsDir(deps.assetsDir);

  app.get(`${basePath}/assets/:assetId/meta`, (c) => {
    const assetId = c.req.param("assetId");
    const filePath = resolveSafeAssetPath(assetsDir, assetId);
    if (!filePath) return c.json({ error: "Invalid asset ID" }, 400);
    if (!existsSync(filePath)) return c.json({ error: "Asset not found" }, 404);
    const st = statSync(filePath);
    if (!st.isFile()) return c.json({ error: "Asset not found" }, 404);

    const encoded = encodeURIComponent(assetId);
    const thumbPath = resolveSafeAssetPath(assetsDir, assetId, "thumbs");
    return c.json({
      kind: "image",
      assetId,
      mimeType: contentTypeFor(assetId),
      sizeBytes: st.size,
      hasThumbnail: Boolean(thumbPath && existsSync(thumbPath)),
      url: `${basePath}/assets/${encoded}`,
      thumbnailUrl: `${basePath}/assets/${encoded}/thumb`,
    });
  });

  app.get(`${basePath}/assets/:assetId/thumb`, (c) => {
    const assetId = c.req.param("assetId");
    const fullPath = resolveSafeAssetPath(assetsDir, assetId);
    if (!fullPath) return c.json({ error: "Invalid asset ID" }, 400);
    if (!existsSync(fullPath)) return c.json({ error: "Asset not found" }, 404);

    const thumbPath = resolveSafeAssetPath(assetsDir, assetId, "thumbs");
    const servePath = thumbPath && existsSync(thumbPath) ? thumbPath : fullPath;
    const bytes = readFileSync(servePath);
    return new Response(bytes, {
      status: 200,
      headers: {
        "Content-Type": contentTypeFor(assetId),
        "Content-Length": String(bytes.byteLength),
        "Cache-Control": "private, max-age=31536000, immutable",
        "X-Content-Type-Options": "nosniff",
      },
    });
  });

  app.get(`${basePath}/assets/:assetId`, (c) => {
    const assetId = c.req.param("assetId");
    const filePath = resolveSafeAssetPath(assetsDir, assetId);
    if (!filePath) return c.json({ error: "Invalid asset ID" }, 400);
    if (!existsSync(filePath)) return c.json({ error: "Asset not found" }, 404);
    const st = statSync(filePath);
    if (!st.isFile()) return c.json({ error: "Asset not found" }, 404);

    const bytes = readFileSync(filePath);
    return new Response(bytes, {
      status: 200,
      headers: {
        "Content-Type": contentTypeFor(assetId),
        "Content-Length": String(bytes.byteLength),
        "Cache-Control": "private, max-age=31536000, immutable",
        "X-Content-Type-Options": "nosniff",
      },
    });
  });
}
