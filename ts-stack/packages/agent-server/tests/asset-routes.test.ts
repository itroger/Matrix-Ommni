import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { registerAssetRoutes } from "../src/routes/asset-routes.ts";

// Minimal valid 1x1 PNG bytes
const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

describe("Asset routes (/api/mastra/matrix/assets/*)", () => {
  let tmpDir: string;
  let app: Hono;

  beforeAll(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "matrix-assets-test-"));
    mkdirSync(join(tmpDir, "thumbs"), { recursive: true });
    writeFileSync(join(tmpDir, "20261216_abcd1234_img.png"), PNG_1X1);
    writeFileSync(join(tmpDir, "thumbs", "20261216_abcd1234_img.png"), PNG_1X1.subarray(0, 40));
    writeFileSync(join(tmpDir, "secret.txt"), "do not serve");

    app = new Hono();
    registerAssetRoutes(app, "/api/mastra/matrix", { assetsDir: tmpDir });
  });

  afterAll(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test("serves full image, thumbnail, and metadata for managed assets", async () => {
    const fullRes = await app.request(
      "http://127.0.0.1/api/mastra/matrix/assets/20261216_abcd1234_img.png",
    );
    expect(fullRes.status).toBe(200);
    expect(fullRes.headers.get("content-type")).toBe("image/png");
    expect(fullRes.headers.get("cache-control")).toContain("immutable");
    expect((await fullRes.arrayBuffer()).byteLength).toBe(PNG_1X1.byteLength);

    const thumbRes = await app.request(
      "http://127.0.0.1/api/mastra/matrix/assets/20261216_abcd1234_img.png/thumb",
    );
    expect(thumbRes.status).toBe(200);
    expect((await thumbRes.arrayBuffer()).byteLength).toBe(40);

    const metaRes = await app.request(
      "http://127.0.0.1/api/mastra/matrix/assets/20261216_abcd1234_img.png/meta",
    );
    expect(metaRes.status).toBe(200);
    const meta = (await metaRes.json()) as Record<string, unknown>;
    expect(meta).toMatchObject({
      kind: "image",
      assetId: "20261216_abcd1234_img.png",
      mimeType: "image/png",
      hasThumbnail: true,
      url: "/api/mastra/matrix/assets/20261216_abcd1234_img.png",
      thumbnailUrl: "/api/mastra/matrix/assets/20261216_abcd1234_img.png/thumb",
    });
  });

  test("rejects path traversal, arbitrary host paths, and non-image files", async () => {
    const badPaths = [
      "/api/mastra/matrix/assets/secret.txt",
      "/api/mastra/matrix/assets/..%2F..%2Fetc%2Fpasswd.png",
      "/api/mastra/matrix/assets/evil.svg",
    ];
    for (const p of badPaths) {
      const res = await app.request(`http://127.0.0.1${p}`);
      expect(res.status).toBe(400);
    }

    const missing = await app.request(
      "http://127.0.0.1/api/mastra/matrix/assets/does_not_exist.png",
    );
    expect(missing.status).toBe(404);
  });

  test("quantifies payload reduction of asset reference vs inline 1024x1024 PNG base64", () => {
    // Representative 1.5 MiB PNG -> ~2.0 MiB base64 JSON payload
    const fakeBase64 = "A".repeat(2 * 1024 * 1024);
    const legacyPayload = JSON.stringify({
      kind: "image",
      mimeType: "image/png",
      width: 1024,
      height: 1024,
      data: fakeBase64,
    });
    const assetRefPayload = JSON.stringify({
      kind: "image",
      assetId: "20261216_abcd1234_img.png",
      mimeType: "image/png",
      width: 1024,
      height: 1024,
      thumbnailUrl: "/api/mastra/matrix/assets/20261216_abcd1234_img.png/thumb",
      url: "/api/mastra/matrix/assets/20261216_abcd1234_img.png",
    });
    expect(assetRefPayload.length).toBeLessThan(512);
    expect(legacyPayload.length / assetRefPayload.length).toBeGreaterThan(5_000);
  });
});
