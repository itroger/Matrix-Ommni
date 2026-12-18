import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { loadCoreConfig } from "@matrix-agent/core-infra";
import { Hono } from "hono";
import { OmniClient } from "../../client-sdk/src/index.ts";
import { expandCapabilities } from "../src/mastra/workspace/capabilities.ts";
import { registerCapabilityRoutes } from "../src/routes/capability-routes.ts";

let root: string;
let app: Hono;
let client: OmniClient;
function put(path: string, body: string) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), body);
}
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "matrix-project-"));
  app = new Hono();
  registerCapabilityRoutes(
    app,
    "/api/mastra/matrix",
    loadCoreConfig({
      ...process.env,
      OMNI_WORKSPACE_ROOTS: root,
      OPENCODE_ENABLED: "false",
    }),
  );
  client = new OmniClient({
    baseUrl: "http://localhost",
    fetch: (input, init) => app.request(input instanceof Request ? input : String(input), init),
  });
  put(".matrix/commands/check.md", "---\ndescription: Review\n---\nCheck $ARGUMENTS");
  put(".opencode/commands/check.md", "duplicate");
  put(".agents/skills/demo/SKILL.md", "---\nname: audit\n---\nRead tests");
  put(".agents/skills/demo/example.md", "Example");
  put("src/main.ts", "hello");
  put(
    ".matrix/references.json",
    JSON.stringify([
      { name: "entry", path: "src/main.ts" },
      { name: "secret", path: ".env" },
      { name: "outside", path: "../" },
    ]),
  );
  put(".env", "secret");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

test("Matrix discovers and resolves project items without an OpenCode engine", async () => {
  expect(await client.listProjectCommands(root)).toEqual([
    { name: "check", description: "Review" },
  ]);
  expect((await client.listProjectSkills(root)).map((s) => s.id)).toEqual(["audit"]);
  expect((await client.readProjectSkillFile("audit", "example.md", root)).content).toBe("Example");
  expect((await client.listProjectReferences(root)).map((r) => r.name)).toEqual(["entry"]);
  expect(await client.listProjectFiles({ workspacePath: root })).toEqual([
    { path: "src", type: "directory" },
  ]);
  expect(await client.findProjectFiles({ workspacePath: root, query: "main" })).toEqual([
    { path: "src/main.ts", type: "file" },
  ]);
  const expanded = await expandCapabilities(root, "/check /skill audit @entry");
  expect(expanded).toContain("Check /skill audit @entry");
  expect(expanded).toContain("Read tests");
  expect(expanded).toContain("@entry = src/main.ts");
  expect(await expandCapabilities(root, "hello")).toBe("hello");
});

test("Matrix rejects unbound roots, links and sensitive or escaping paths", async () => {
  const url = "/api/mastra/matrix/capabilities/commands";
  expect((await app.request(url)).status).toBe(400);
  expect((await app.request(`${url}?workspace=/`)).status).toBe(403);
  symlinkSync(join(root, ".env"), join(root, ".matrix/commands/leak.md"));
  expect(await client.listProjectCommands(root)).toHaveLength(1);
  for (const path of ["../example.md", ".env", "/etc/passwd"]) {
    await expect(client.readProjectSkillFile("audit", path, root)).rejects.toThrow();
  }
});
