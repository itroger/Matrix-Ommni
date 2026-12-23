import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { OmniModelRegistryEntry } from "@matrix-agent/shared-types";
import { z } from "zod";
import type { CoreConfig } from "../config.ts";
import { localModelProvider } from "./local-model-channel.ts";
import { DEFAULT_WORKLOAD_MEMORY_MB, type MlxWorkloadKind } from "./mlx-queue.ts";
import type { ModelCapabilityProfile } from "./model-profile.ts";

type Kind = MlxWorkloadKind | "deepseek" | "opencode";
type Profile = (provider: ModelCapabilityProfile["provider"], id: string) => ModelCapabilityProfile;
type State = { model: string; loaded: boolean; resident: boolean; busy?: boolean };
type Entry = { kind: Kind; modelId: string; endpoint: string; root?: string };

export function estimatedMemoryMb(kind: MlxWorkloadKind, id: string) {
  // FLUX Klein BF16 has roughly 20 GB of weights before inference buffers.
  if (kind === "imagegen" && /flux-3-image-klein-bf16/i.test(id)) return 24576;
  const params = id.match(/(?:^|[-_/])e?(\d+(?:\.\d+)?)b(?=$|[-_])/i);
  const bits = id.match(/(?:^|[-_/])(\d+)[-_]?bit/i);
  // Weight estimate plus 25% runtime allowance, with the workload floor.
  const weightMb = params && bits ? (Number(params[1]) * 1e9 * Number(bits[1])) / 8 / 1048576 : 0;
  return Math.max(DEFAULT_WORKLOAD_MEMORY_MB[kind], Math.ceil(weightMb * 1.25));
}

export function localServiceRoot(endpoint: string) {
  if (!URL.canParse(endpoint)) return;
  const url = new URL(endpoint);
  if (
    !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
    !["http:", "https:"].includes(url.protocol)
  )
    return;
  return url.origin + url.pathname.replace(/\/+$/, "").replace(/\/v1$/, "");
}

// Mirror Swift's local directory and Hugging Face cache lookup. Incomplete
// snapshots must not be advertised as downloaded.
async function downloadStatus(id: string) {
  const roots = [
    process.env.HUGGINGFACE_HUB_CACHE,
    join(process.env.HF_HOME || join(homedir(), ".cache/huggingface"), "hub"),
    join(homedir(), ".cache/huggingface/hub"),
    join(homedir(), "Library/Caches/huggingface/hub"),
  ];
  const dirs = [id.replace(/^~\//, `${homedir()}/`)];
  for (const root of new Set(roots)) {
    if (!root) continue;
    const snapshots = join(root, `models--${id.replaceAll("/", "--")}`, "snapshots");
    for (const rev of await readdir(snapshots).catch(() => [])) dirs.push(join(snapshots, rev));
  }
  let partial = false;
  for (const dir of dirs) {
    const files: string[] = await readdir(dir).catch(() => []);
    if (!files.length) continue;
    partial = true;
    const weights = files.filter((f) => f.endsWith(".safetensors"));
    const shards = weights[0]?.match(/-of-(\d+)\.safetensors$/);
    if (
      files.includes("config.json") &&
      weights.length &&
      (!shards || weights.length === Number(shards[1])) &&
      (
        await Promise.all(
          [...weights, "config.json"].map((f) =>
            stat(join(dir, f)).then(
              (s) => s.size > 0,
              () => false,
            ),
          ),
        )
      ).every(Boolean)
    )
      return "cached";
  }
  return partial ? "partial" : "unknown";
}

const health = z.object({
  model: z.string(),
  loaded: z.boolean(),
  engine: z.string().optional(),
  pup_loaded: z.boolean().optional(),
  resident: z.boolean().optional(),
  busy: z.boolean().optional(),
});
const unloaded = z.object({ loaded: z.literal(false), pup_loaded: z.literal(false).optional() });

async function probe(entry: Entry): Promise<State | undefined> {
  if (!entry.root) return;
  try {
    const res = await fetch(`${entry.root}/health`, {
      signal: AbortSignal.timeout(1500),
      redirect: "error",
    });
    if (!res.ok) return;
    const data = health.safeParse(await res.json()).data;
    if (!data) return;
    if (
      entry.kind === "imagegen" ? typeof data.pup_loaded !== "boolean" : data.engine !== "mlx-swift"
    )
      return;
    return {
      model: data.model,
      loaded: data.loaded,
      resident: data.loaded || data.pup_loaded === true || data.resident === true,
      busy: data.busy === true,
    };
  } catch {
    return;
  }
}

export class ModelRegistry {
  private readonly entries: readonly Entry[];
  private readonly endpoints: Record<Kind, string>;
  readonly textModels: readonly string[];

  constructor(
    config: CoreConfig,
    private readonly profile: Profile,
  ) {
    this.textModels = [...new Set(config.MLX_MODELS)];
    this.endpoints = {
      llm: config.MLX_BASE_URL,
      vlm: config.MLX_VLM_BASE_URL,
      embedding: config.EMBEDDING_BASE_URL,
      imagegen: config.IMAGEGEN_BASE_URL,
      deepseek: config.DEEPSEEK_BASE_URL,
      opencode: config.OPENCODE_BASE_URL,
    };
    const local = (kind: MlxWorkloadKind, modelId: string, endpoint: string): Entry => ({
      kind,
      modelId,
      endpoint,
      root: localServiceRoot(endpoint),
    });
    const configuredIds = new Set([...this.textModels, config.MLX_DEFAULT_MODEL]);
    if (config.MLX_FAST_MODEL) configuredIds.add(config.MLX_FAST_MODEL);
    const textEntries: Entry[] = [];
    const vlmEntries: Entry[] = [];
    for (const id of configuredIds) {
      if (localModelProvider(config, id) === "mlx-vlm") {
        vlmEntries.push(local("vlm", id, config.MLX_VLM_BASE_URL));
      } else {
        textEntries.push(local("llm", id, config.MLX_BASE_URL));
      }
    }
    if (!vlmEntries.some((entry) => entry.modelId === config.MLX_VLM_MODEL)) {
      vlmEntries.unshift(local("vlm", config.MLX_VLM_MODEL, config.MLX_VLM_BASE_URL));
    }
    const cloudEntry: Entry = config.OPENCODE_API_KEY?.trim()
      ? { kind: "opencode", modelId: config.OPENCODE_MODEL, endpoint: config.OPENCODE_BASE_URL }
      : { kind: "deepseek", modelId: config.DEEPSEEK_MODEL, endpoint: config.DEEPSEEK_BASE_URL };
    this.entries = [
      ...textEntries,
      ...vlmEntries,
      local("embedding", config.EMBEDDING_MODEL, config.EMBEDDING_BASE_URL),
      local("imagegen", config.IMAGEGEN_MODEL, config.IMAGEGEN_BASE_URL),
      cloudEntry,
    ];
  }

  endpoint(kind: Kind): string {
    return this.endpoints[kind];
  }

  private async states(exclude?: string) {
    const services = new Map(
      this.entries.filter((e) => e.root && e.root !== exclude).map((e) => [e.root, e]),
    );
    return new Map(
      await Promise.all([...services].map(async ([root, e]) => [root, await probe(e)] as const)),
    );
  }

  async snapshot(): Promise<OmniModelRegistryEntry[]> {
    const states = await this.states();
    return Promise.all(
      this.entries.map(async ({ kind, modelId, endpoint, root }) => {
        const state = states.get(root);
        const profile =
          kind === "embedding" || kind === "imagegen"
            ? undefined
            : this.profile(kind === "llm" ? "mlx" : kind === "vlm" ? "mlx-vlm" : kind, modelId);
        const url = new URL(endpoint);
        return {
          kind,
          modelId,
          endpoint: url.origin + url.pathname,
          capabilities: profile
            ? [
                "chat",
                ...(profile.supportsTools ? ["tools"] : []),
                ...(profile.supportsVision ? ["vision"] : []),
                ...(profile.supportsAudio ? ["audio"] : []),
                ...(profile.supportsReasoning ? ["reasoning"] : []),
                ...(profile.supportsStructuredOutput ? ["structured-output"] : []),
              ]
            : [kind],
          contextWindow: profile?.contextWindow,
          quantization: modelId
            .match(/(?:^|[-_/])(\d+[-_]?bit|bf16|fp16|q\d+(?:_\w+)?)(?=$|[-_])/i)?.[1]
            ?.toLowerCase(),
          estimatedMemoryMb:
            kind === "deepseek" || kind === "opencode" ? undefined : estimatedMemoryMb(kind, modelId),
          downloadStatus: root ? await downloadStatus(modelId) : "external",
          runtimeStatus: !root
            ? "external"
            : !state
              ? "unknown"
              : state.model === modelId && state.loaded
                ? "loaded"
                : "unloaded",
          switchPolicy: !root ? "external" : kind === "embedding" ? "budget" : "exclusive",
        };
      }),
    );
  }

  // Called only while holding the queue slot. Never evict remote providers.
  async prepare(
    kind: MlxWorkloadKind,
    budget: number,
    requestedMb: number,
    onUnload: (kind: MlxWorkloadKind) => void,
  ) {
    const target = this.entries.find((e) => e.kind === kind);
    if (!target?.root) return;
    const states = await this.states(target.root);
    if ([...states.values()].some((state) => state?.busy)) throw new Error("MLX service busy");
    let retained = false;
    for (const entry of this.entries) {
      const { root, kind: other } = entry;
      if (!root || root === target.root || other === "deepseek" || other === "opencode") continue;
      const state = states.get(root);
      if (!state?.resident) continue;
      const total = requestedMb + estimatedMemoryMb(other, state.model);
      if ((kind === "embedding" || other === "embedding") && total <= budget && !retained) {
        retained = true;
        states.delete(root);
        continue;
      }
      const response = await fetch(`${root}/unload`, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(15000),
      });
      if (!response.ok) throw new Error(`MLX unload failed: ${other}`);
      const result = await response.json();
      if (!unloaded.safeParse(result).success) throw new Error(`MLX still resident: ${other}`);
      states.delete(root);
      onUnload(other);
    }
  }
}
