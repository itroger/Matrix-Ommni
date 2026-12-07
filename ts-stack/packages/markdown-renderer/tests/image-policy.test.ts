import { describe, expect, test } from "bun:test";
import { isSafeImageSrc } from "../src/streamdown.tsx";

describe("markdown image policy (isSafeImageSrc)", () => {
  test("allows data:, blob: and app://local sources", () => {
    expect(isSafeImageSrc("data:image/png;base64,iVBORw0KGgo=")).toBe(true);
    expect(isSafeImageSrc("blob:http://localhost:3000/uuid")).toBe(true);
    expect(isSafeImageSrc("app://local/assets/shot.png")).toBe(true);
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
});
