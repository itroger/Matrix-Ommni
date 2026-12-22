import { join } from "node:path";
import { swiftBinary } from "./build.ts";
import { rememberModel, stopModel } from "./model-process.ts";
import {
  bootout,
  env,
  executable,
  failure,
  launch,
  poll,
  port,
  request,
  root,
  run,
} from "./process.ts";

type ModelService = "mlx" | "vlm" | "embeddings" | "imagegen";
const bootModel =
  env.MLX_BOOT_MODEL || env.MLX_DEFAULT_MODEL || "mlx-community/gemma-4-26b-a4b-it-4bit";
const requiresVlm = (model: string) => /muse[-_ ]?glimmer/i.test(model);
const services = {
  mlx: { name: "mlx-lm", prefix: "MLX", fallback: 8081, model: bootModel },
  vlm: {
    name: "mlx-vlm",
    prefix: "MLX_VLM",
    fallback: 8082,
    model: env.MLX_VLM_MODEL || "mlx-community/flux-3-image-klein-pup-4bit",
  },
  embeddings: {
    name: "mlx-embeddings",
    prefix: "MLX_EMBEDDING",
    fallback: 8084,
    model: env.MLX_EMBEDDING_MODEL || "mlx-community/embeddinggemma-2-8bit",
  },
  imagegen: {
    name: "mlx-imagegen",
    prefix: "MLX_IMAGE",
    fallback: 8083,
    model: env.MLX_IMAGE_MODEL || "mlx-community/flux-3-image-klein-bf16",
  },
} as const;

function modelPort(key: ModelService) {
  const { prefix, fallback } = services[key];
  return port(env[`${prefix}_PORT`], fallback);
}

function python() {
  const venv = join(root, "infra/.venv/bin/python");
  const bin = executable(env.MATRIX_PYTHON)
    ? env.MATRIX_PYTHON
    : executable(venv)
      ? venv
      : "python3";
  if (run(bin, "-c", "import mlx_vlm.models.flux3.pipeline").status !== 0)
    throw new Error("Image generation unavailable. Run uv sync --project infra --extra imagegen");
  return bin;
}

function swiftArgs(key: Exclude<ModelService, "imagegen">, model: string, lazy: boolean) {
  const { prefix } = services[key];
  const value = (suffix: string) => env[`${prefix}_${suffix}`];
  const args = [key === "mlx" ? "text" : key];
  if (key === "embeddings" || lazy) args.push("--no-preload");
  args.push(
    "--model",
    model,
    "--host",
    value("HOST") || "127.0.0.1",
    "--port",
    String(modelPort(key)),
  );
  if (key === "embeddings")
    args.push(
      "--max-length",
      value("MAX_LENGTH") || "512",
      "--dimensions",
      value("DIMENSIONS") || env.EMBEDDING_DIMENSIONS || "2304",
    );
  else args.push("--max-tokens", value("MAX_TOKENS") || "8192");
  const limit = value("MAX_BODY_BYTES");
  if (limit) args.push("--max-body-bytes", limit);
  return args;
}

async function swiftHealth(p: number) {
  const { ok, body } = await request(p);
  if (ok)
    try {
      return JSON.parse(body) as { engine?: string; loaded?: boolean; model?: string };
    } catch {}
  return undefined;
}

async function generationReady(p: number, model: string, vlm = false) {
  const { status, body } = await request(p, "/v1/responses", model, vlm ? 60000 : 30000);
  if (status !== 200) return false;
  try {
    const response = JSON.parse(body);
    // The one-token probe can stop at the output limit before completing.
    return (
      response?.object === "response" &&
      response.error == null &&
      (response.status === "completed" ||
        (response.status === "incomplete" &&
          response.incomplete_details?.reason === "max_output_tokens"))
    );
  } catch {
    return false;
  }
}

export class ReadinessTimeout extends Error {}

export async function restartModel(key: ModelService, override?: string, flag?: string) {
  const model = override || services[key].model;
  if (key === "mlx" && requiresVlm(model)) key = "vlm";
  const { name } = services[key];
  const p = modelPort(key);
  const lazy = key === "vlm" && flag === "--lazy";
  // Check Python dependencies before taking down a working image server.
  const command =
    key === "imagegen"
      ? [python(), join(root, "infra/mlx-imagegen/server.py"), "--port", String(p)]
      : [swiftBinary(), ...swiftArgs(key, model, lazy)];
  if (key === "mlx") bootout("mlx-lm");
  await stopModel(name, { binary: command[0]!, port: p });
  console.log("Starting", name, "on", p, model);
  const child = launch(name, command);
  try {
    rememberModel(name, child.pid, p);
  } catch (error) {
    child.kill();
    throw error;
  }
  const [attempts, delay] =
    key === "imagegen"
      ? [40, 1000]
      : key === "embeddings"
        ? [60, 500]
        : lazy
          ? [60, 1000]
          : [150, 2000];
  const ready = await poll(
    async () => {
      const ok = lazy
        ? (await swiftHealth(p))?.engine === "mlx-swift"
        : key === "embeddings" || key === "imagegen"
          ? (await request(p)).ok
          : await generationReady(p, model, key === "vlm");
      if (!ok && child.exitCode !== null) throw failure(name);
      return ok;
    },
    attempts,
    delay,
  );
  if (!ready) throw new ReadinessTimeout(failure(name).message);
  console.log(name, "ready on", p);
}

export async function optional(action: () => Promise<void>) {
  try {
    await action();
  } catch (error) {
    console.warn(error instanceof Error ? error.message : error);
  }
}

export async function startModels() {
  const text = modelPort("mlx"),
    vlm = modelPort("vlm");
  if (requiresVlm(bootModel)) {
    const health = await swiftHealth(vlm);
    if (!health?.loaded || health.model !== bootModel) {
      bootout("mlx-lm");
      await stopModel("mlx-lm");
      await optional(() => restartModel("vlm", bootModel));
    }
  } else {
    if ((await swiftHealth(text))?.engine !== "mlx-swift" || !(await generationReady(text, "")))
      await restartModel("mlx");
  }
  for (const key of ["embeddings", "imagegen"] as const) {
    if (!(await request(modelPort(key))).ok) await optional(() => restartModel(key));
  }
  if ((await swiftHealth(vlm))?.engine !== "mlx-swift")
    await optional(() => restartModel("vlm", undefined, "--lazy"));
}
