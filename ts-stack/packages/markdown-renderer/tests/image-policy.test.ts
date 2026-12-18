import { describe, expect, test } from "bun:test";
import { extractImageResult } from "../src/components.tsx";
import { isHttpUrl, isSafeImageSrc } from "../src/streamdown.tsx";

describe("markdown image policy (isSafeImageSrc)", () => {
  test("allows raster data:, blob: and app://local sources", () => {
    expect(isSafeImageSrc("data:image/png;base64,iVBORw0KGgo=")).toBe(true);
    expect(isSafeImageSrc("data:image/jpeg;base64,/9j/4AAQ")).toBe(true);
    expect(isSafeImageSrc("data:image/webp;base64,UklGR")).toBe(true);
    expect(isSafeImageSrc("data:image/gif;base64,R0lGOD")).toBe(true);
    expect(isSafeImageSrc("blob:http://localhost:3000/uuid")).toBe(true);
    expect(isSafeImageSrc("app://local/assets/shot.png")).toBe(true);
  });

  test("rejects SVG data URIs", () => {
    expect(isSafeImageSrc("data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=")).toBe(false);
    expect(isSafeImageSrc("data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg'/>")).toBe(
      false,
    );
    expect(isSafeImageSrc("DATA:IMAGE/SVG+XML;utf8,<svg/>")).toBe(false);
  });

  test("allows same-origin relative and site-absolute paths", () => {
    expect(isSafeImageSrc("screenshot.png")).toBe(true);
    expect(isSafeImageSrc("./attachments/img.png")).toBe(true);
    expect(isSafeImageSrc("/static/img.png")).toBe(true);
  });

  test("rejects external and unknown-scheme sources", () => {
    expect(isSafeImageSrc("https://cdn.example.com/pixel.gif")).toBe(false);
    expect(isSafeImageSrc("http://example.com/a.png")).toBe(false);
    expect(isSafeImageSrc("//tracker.example.com/a.png")).toBe(false);
    expect(isSafeImageSrc("javascript:alert(1)")).toBe(false);
    expect(isSafeImageSrc("vbscript:x")).toBe(false);
    expect(isSafeImageSrc("file:///etc/passwd")).toBe(false);
    expect(isSafeImageSrc("HTTPS://TRACKER.EXAMPLE.COM/A.PNG")).toBe(false);
  });

  test("rejects degenerate inputs", () => {
    expect(isSafeImageSrc("")).toBe(false);
    expect(isSafeImageSrc("#fragment-only")).toBe(false);
  });

  test("isHttpUrl allows only http: and https: URLs", () => {
    expect(isHttpUrl("https://example.com/img.png")).toBe(true);
    expect(isHttpUrl("http://example.com/img.png")).toBe(true);
    expect(isHttpUrl("javascript:alert(1)")).toBe(false);
    expect(isHttpUrl("data:image/svg+xml,<svg/>")).toBe(false);
    expect(isHttpUrl("file:///etc/passwd")).toBe(false);
  });
});

describe("extractImageResult (asset references & legacy base64)", () => {
  test("prefers asset thumbnailUrl for inline display and url for full resolution", () => {
    const res = extractImageResult({
      kind: "image",
      assetId: "20261216_abcd_img.png",
      mimeType: "image/png",
      width: 1024,
      height: 1024,
      thumbnailUrl: "/api/mastra/matrix/assets/20261216_abcd_img.png/thumb",
      url: "/api/mastra/matrix/assets/20261216_abcd_img.png",
    });
    expect(res).toEqual({
      dataUrl: "/api/mastra/matrix/assets/20261216_abcd_img.png/thumb",
      fullUrl: "/api/mastra/matrix/assets/20261216_abcd_img.png",
      thumbnailUrl: "/api/mastra/matrix/assets/20261216_abcd_img.png/thumb",
      assetId: "20261216_abcd_img.png",
      width: 1024,
      height: 1024,
      summary: "已生成图片 1024×1024",
    });
  });

  test("preserves backward compatibility with legacy inline base64 payloads", () => {
    const res = extractImageResult({
      kind: "image",
      mimeType: "image/png",
      data: "iVBORw0KGgo=",
      width: 512,
      height: 512,
    });
    expect(res?.dataUrl).toBe("data:image/png;base64,iVBORw0KGgo=");
    expect(res?.fullUrl).toBe("data:image/png;base64,iVBORw0KGgo=");
  });

  test("prefers inline base64 over authenticated/host-relative asset URLs", () => {
    const res = extractImageResult({
      kind: "image",
      assetId: "20261217_121438_07e7ea92_img.png",
      mimeType: "image/png",
      data: "iVBORw0KGgo=",
      url: "/api/mastra/matrix/assets/20261217_121438_07e7ea92_img.png",
      thumbnailUrl: "/api/mastra/matrix/assets/20261217_121438_07e7ea92_img.png/thumb",
      width: 1024,
      height: 1024,
    });
    expect(res?.dataUrl).toBe("data:image/png;base64,iVBORw0KGgo=");
    expect(res?.fullUrl).toBe("data:image/png;base64,iVBORw0KGgo=");
  });

  test("uses inline base64 for legacy results carrying a dead /images service URL", () => {
    const res = extractImageResult({
      kind: "image",
      mimeType: "image/png",
      data: "iVBORw0KGgo=",
      url: "/images/20261214_171146_ed411c2c_img.png",
      width: 1024,
      height: 1024,
    });
    expect(res?.dataUrl).toBe("data:image/png;base64,iVBORw0KGgo=");
    expect(res?.fullUrl).toBe("data:image/png;base64,iVBORw0KGgo=");
  });

  test("rejects SVG mime types and external/traversal asset URLs", () => {
    expect(
      extractImageResult({ kind: "image", mimeType: "image/svg+xml", data: "PHN2Zz4=" }),
    ).toBeNull();
    expect(
      extractImageResult({
        kind: "image",
        mimeType: "image/png",
        url: "https://evil.example/a.png",
      }),
    ).toBeNull();
    expect(
      extractImageResult({
        kind: "image",
        mimeType: "image/png",
        url: "/api/mastra/matrix/assets/../secret.png",
      }),
    ).toBeNull();
  });
});
