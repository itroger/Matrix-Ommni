import { MATRIX_API, type OmniHttpContext } from "./http.ts";

/**
 * Builds the authenticated URL for a managed local image/attachment asset
 * served by `GET /api/mastra/matrix/assets/:assetId`.
 */
export function getAssetUrl(
  ctx: Pick<OmniHttpContext, "baseUrl">,
  assetId: string,
  variant: "full" | "thumb" | "meta" = "full",
): string {
  const encoded = encodeURIComponent(assetId);
  if (variant === "thumb") return `${ctx.baseUrl}${MATRIX_API}/assets/${encoded}/thumb`;
  if (variant === "meta") return `${ctx.baseUrl}${MATRIX_API}/assets/${encoded}/meta`;
  return `${ctx.baseUrl}${MATRIX_API}/assets/${encoded}`;
}
