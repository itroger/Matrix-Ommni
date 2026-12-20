import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildSwiftServer } from "./build.ts";
import { bootout, env, launchdDomain, root } from "./process.ts";

function render(template: string, home: string) {
  const paths = new Map([
    ["__REPO_ROOT__", root],
    ["__BUN_BIN__", Bun.which("bun") ?? process.execPath],
    ["__HOME__", home],
  ]);
  // Drop template-only comments before inserting paths that may contain "--".
  return template.replace(/<!--.*?-->/gs, "").replace(/__[A-Z_]+__/g, (key) => {
    const value = paths.get(key);
    if (!value) throw new Error(`Unknown launchd placeholder: ${key}`);
    return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  });
}

export function installLaunchd() {
  const home = env.HOME;
  if (!home) throw new Error("HOME is required to install launchd agents");
  const agents = join(home, "Library/LaunchAgents");
  mkdirSync(agents, { recursive: true });
  mkdirSync(join(home, "Library/Logs/matrix-agent"), { recursive: true });
  const staging = mkdtempSync(join(agents, ".matrix-agent-"));
  try {
    // Validate the complete pair before replacing either installed configuration.
    const files = (["server", "mlx-lm"] as const).map((label) => {
      const file = `com.matrix-agent.${label}.plist`;
      const template = readFileSync(join(root, "infra/launchd", file), "utf8");
      const staged = join(staging, file);
      writeFileSync(staged, render(template, home));
      if (spawnSync("plutil", ["-lint", staged], { stdio: "inherit" }).status !== 0)
        throw new Error(`Failed to validate ${file}`);
      return { label, staged, destination: join(agents, file) };
    });
    // The plist always targets the release build, regardless of manual MLX overrides.
    buildSwiftServer();
    for (const { label, staged, destination } of files) {
      renameSync(staged, destination);
      bootout(label);
      if (
        spawnSync("launchctl", ["bootstrap", launchdDomain(), destination], { stdio: "inherit" })
          .status !== 0
      )
        throw new Error(`Failed to load ${destination}`);
      console.log("Installed and loaded", destination);
    }
    console.log("Server log: tail -f ~/Library/Logs/matrix-agent/agent-server.stderr.log");
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}
