import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { loadCoreConfig } from "@matrix-agent/core-infra";
import { waitForOpencodeModel } from "../src/opencode/client/capabilities.ts";
import { writeOpencodeProvider } from "../src/opencode/config/provider-config.ts";
import { OpenCodeProviderSync } from "../src/opencode/execution/execution.ts";

async function withHome(run: (file: string) => Promise<void>) {
  const home = mkdtempSync(join(os.tmpdir(), "matrix-provider-"));
  const mock = spyOn(os, "homedir").mockReturnValue(home);
  try {
    expect(os.homedir()).toBe(home);
    await run(join(home, ".config", "opencode", "opencode.json"));
  } finally {
    mock.mockRestore();
    rmSync(home, { recursive: true, force: true });
  }
}

const mlx = { providerID: "mlx-local", id: "demo" };
const env = { OPENCODE_AUTOSTART: "true", MLX_BASE_URL: "data:application/json,{}" };

test("coalesces concurrent sync, retries failed discovery, and caches only success", () =>
  withHome(async (file) => {
    let checks = 0;
    const checkIndex = async () => {
      if (++checks === 1) throw new Error("discovery failed");
    };
    const config = loadCoreConfig(env);
    const sync = new OpenCodeProviderSync(config, checkIndex);
    const first = sync.ensureFor(mlx, "/project");
    expect(sync.ensureFor(mlx, "/project")).toBe(first);
    await expect(first).rejects.toThrow("discovery failed");
    expect(await sync.ensureFor(mlx, "/project")).toBe(true);
    expect(await sync.ensureFor(mlx, "/project")).toBe(true);
    expect(await new OpenCodeProviderSync(config, checkIndex).ensureFor(mlx, "/project")).toBe(
      true,
    );
    expect(checks).toBe(2);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  }));

test("never checks configured or discovery-only servers", async () => {
  for (const extra of [
    { OPENCODE_SERVER_URL: "http://localhost:1234" },
    { OPENCODE_AUTOSTART: "false" },
  ]) {
    await withHome(async () => {
      const sync = new OpenCodeProviderSync(loadCoreConfig({ ...env, ...extra }), async () => {
        throw new Error("unexpected discovery");
      });
      expect(await sync.ensureFor(mlx, "/project")).toBe(true);
    });
  }
});

test("preserves equivalent and malformed existing configuration", () =>
  withHome(async (file) => {
    let writes = 0;
    const changed = () => {
      writes++;
    };
    expect(writeOpencodeProvider("test", { a: 1, b: 2 }, changed)).toBe(true);
    expect(writeOpencodeProvider("test", { b: 2, a: 1 }, changed)).toBe(true);
    writeFileSync(file, "{invalid");
    expect(writeOpencodeProvider("test", {}, changed)).toBe(false);
    expect(readFileSync(file, "utf8")).toBe("{invalid");
    expect(writes).toBe(1);
  }));

test("waits for the requested provider and model in the execution workspace", async () => {
  let attempts = 0;
  await waitForOpencodeModel(
    {
      async list(input, options) {
        expect(input?.location?.directory).toBe("/project");
        expect(options?.signal).toBeDefined();
        attempts++;
        return {
          location: { directory: "/project" },
          data: [
            {
              id: attempts === 2 ? "other" : mlx.id,
              providerID: attempts === 1 ? "other" : mlx.providerID,
              modelID: mlx.id,
              name: "Demo",
              capabilities: { tools: true, input: ["text"], output: ["text"] },
              variants: [],
              time: { released: 0 },
              cost: [],
              status: "active",
              enabled: true,
              limit: { context: 4096, output: 1024 },
            },
          ],
        };
      },
    },
    mlx,
    "/project",
  );
  expect(attempts).toBe(3);
});
