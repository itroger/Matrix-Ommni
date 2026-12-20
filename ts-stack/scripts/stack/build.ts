import { spawnSync } from "node:child_process";
import {
  accessSync,
  closeSync,
  constants,
  cpSync,
  existsSync,
  mkdirSync,
  openSync,
  rmSync,
  statSync,
  utimesSync,
} from "node:fs";
import { join } from "node:path";
import { env, failure, logs, quitMac, root, run, scripts, stack } from "./process.ts";

function stale(target: string, inputs: string[]) {
  return (
    !existsSync(target) ||
    inputs.some((path) => !existsSync(path)) ||
    Boolean(run("find", ...inputs, "-type", "f", "-newer", target, "-print", "-quit").stdout)
  );
}

export function executable(path?: string): path is string {
  if (!path) return false;
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

export function buildSwiftServer() {
  if (spawnSync("bash", [join(scripts, "build-mlx-swift.sh")], { stdio: "inherit" }).status !== 0)
    throw new Error("MLX Swift build failed");
}

export function swiftBinary() {
  const override = env.MATRIX_MLX_SWIFT_BIN_OVERRIDE;
  if (executable(override)) return override;
  const dir = join(root, "apple-stack/MLXSwiftServer");
  const bin = env.MATRIX_MLX_SWIFT_BIN || join(dir, ".build/release/mlx-swift-server");
  if (
    env.MATRIX_MLX_SWIFT_NO_BUILD !== "1" &&
    (!executable(bin) ||
      env.MATRIX_MLX_SWIFT_REBUILD === "1" ||
      stale(bin, [join(dir, "Sources"), join(dir, "Package.swift")]))
  ) {
    buildSwiftServer();
  }
  if (!executable(bin)) throw new Error(`Missing ${bin}; run infra/scripts/build-mlx-swift.sh`);
  return bin;
}

const mac = join(root, "apple-stack/macOS-App");
const webview = join(stack, "apps/webview");
const lock = join(stack, "bun.lock");
const inputs = [
  ...["apps/webview", "packages/markdown-renderer", "packages/shared-types"].flatMap((dir) => [
    join(stack, dir, "src"),
    join(stack, dir, "package.json"),
  ]),
  join(webview, "index.html"),
  join(webview, "vite.config.ts"),
  join(stack, "tsconfig.base.json"),
  lock,
  import.meta.path,
];

export function bundle() {
  const stage = join(mac, "Sources/MatrixAgentMac/Resources/WebAssets");
  if (env.MATRIX_FORCE_WEBVIEW_BUILD !== "1" && !stale(join(stage, "index.html"), inputs)) {
    console.log("WKWebView render bundle up to date:", stage);
    return;
  }
  const modules = join(stack, "node_modules");
  const bun = (cwd: string, ...args: string[]) =>
    spawnSync("bun", args, { cwd, stdio: "inherit" }).status === 0;
  if (
    !existsSync(modules) ||
    (existsSync(lock) && statSync(lock).mtimeMs > statSync(modules).mtimeMs)
  ) {
    if (!bun(stack, "install", "--frozen-lockfile") && !bun(stack, "install"))
      throw new Error("Dependency installation failed");
  }
  const started = Date.now() / 1000;
  const dist = join(webview, "dist");
  if (!bun(webview, "run", "build") || !existsSync(join(dist, "index.html")))
    throw new Error("WebView build failed or missing index.html");
  mkdirSync(stage, { recursive: true });
  if (Bun.which("rsync")) {
    if (run("rsync", "-a", "--delete", `${dist}/`, `${stage}/`).status !== 0)
      throw new Error("WebAssets sync failed");
  } else {
    rmSync(stage, { recursive: true, force: true });
    cpSync(dist, stage, { recursive: true });
  }
  // rsync can round mtimes down to whole seconds. Keep edits during the build stale.
  utimesSync(join(stage, "index.html"), started, started);
  console.log("WKWebView render bundle ready:", stage);
}

export async function openMac() {
  const app = join(mac, "dist/Matrix Agent.app");
  const pack = join(scripts, "package-macos-app.sh");
  const sources = [mac, join(root, "apple-stack/Packages/AgentCoreKit")].flatMap((dir) => [
    join(dir, "Sources"),
    join(dir, "Package.swift"),
  ]);
  if (
    env.MATRIX_MACOS_REBUILD === "1" ||
    stale(app, [...sources, ...inputs, pack, join(scripts, "build-webview-bundle.sh")])
  ) {
    const fd = openSync(join(logs, "macos-app-build.log"), "w");
    try {
      if (spawnSync("bash", [pack], { stdio: ["ignore", fd, fd] }).status !== 0)
        throw failure("macos-app-build");
    } finally {
      closeSync(fd);
    }
  }
  if (!existsSync(app)) throw new Error(`Missing ${app}`);
  await quitMac(true);
  if (run("open", app).status !== 0) console.warn("Could not open", app);
}
