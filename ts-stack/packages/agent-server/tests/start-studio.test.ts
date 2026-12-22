import { expect, test } from "bun:test";
import { startStudioBridge } from "../src/mastra/start-studio.ts";

const config = {
  OMNI_HOST: "127.0.0.1",
  OMNI_PORT: 8080,
  MASTRA_STUDIO_PORT: 4111,
  MASTRA_API_PREFIX: "/custom",
};

test("remote Studio never reads Keychain and missing credentials retain manual login", () => {
  expect(
    startStudioBridge({ ...config, OMNI_HOST: "example.org" }, () => {
      throw Error("unexpected read");
    }),
  ).toBeUndefined();
  expect(startStudioBridge(config, () => null)).toBeUndefined();
});

test("Studio restricts local auth to its origin and prefix and preserves preflight and explicit auth", async () => {
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      if (req.url.endsWith("/redirect")) return Response.redirect("https://example.org");
      return Response.json([
        req.headers.get("authorization"),
        req.headers.get("cookie"),
        new URL(req.url).search,
        await req.text(),
      ]);
    },
  });
  const bridge = startStudioBridge({ ...config, OMNI_PORT: upstream.port! }, () => "fixture");
  if (!bridge) throw Error("missing bridge");
  try {
    const origin = "http://localhost:4111";
    const url = new URL("/custom/agents?q=1", bridge.url);
    for (const headers of [
      {},
      { origin: "http://localhost:4112" },
      { origin, host: "foreign.test" },
    ]) {
      expect((await fetch(url, { headers })).status).toBe(403);
    }
    expect((await fetch(new URL("/custom-other", url), { headers: { origin } })).status).toBe(403);
    expect(
      await (
        await fetch(url, { method: "POST", headers: { origin, cookie: "secret" }, body: "data" })
      ).json(),
    ).toEqual(["Bearer fixture", null, "?q=1", "data"]);
    expect(await (await fetch(url, { method: "OPTIONS", headers: { origin } })).json()).toEqual([
      null,
      null,
      "?q=1",
      "",
    ]);
    expect(
      await (await fetch(url, { headers: { origin, authorization: "Bearer explicit" } })).json(),
    ).toEqual(["Bearer explicit", null, "?q=1", ""]);
    expect(
      (await fetch(new URL("/custom/redirect", url), { headers: { origin }, redirect: "manual" }))
        .status,
    ).toBe(302);
  } finally {
    await bridge.stop(true);
    await upstream.stop(true);
  }
});
