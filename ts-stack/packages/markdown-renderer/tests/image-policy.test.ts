import { describe, expect, test } from "bun:test";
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
    expect(isSafeImageSrc("data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg'/>")).toBe(false);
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
