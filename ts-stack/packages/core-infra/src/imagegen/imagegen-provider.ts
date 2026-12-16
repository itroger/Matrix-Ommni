import type { CoreConfig } from "../config.ts";
import type { MLXSerialQueue } from "../llm/mlx-queue.ts";

export interface ImageGenInfo {
  ok: boolean;
  model: string;
  baseUrl: string;
  /** Present when the last health probe failed. */
  error?: string;
}

export interface ImageGenRequest {
  prompt: string;
  width?: number;
  height?: number;
  steps?: number;
  seed?: number;
  /**
   * Expand the prompt with the local FLUX 3 Klein prompt upsampler (PUP)
   * before it reaches the image model. Undefined = server default (on).
   */
  upsample?: boolean;
  /** Override whether mlx-imagegen embeds inline base64 PNG bytes. */
  returnBase64?: boolean;
  /** Optional cancellation signal for queue wait and HTTP request. */
  signal?: AbortSignal;
}

export interface ImageGenEditRequest extends ImageGenRequest {
  /** Absolute paths of reference images (1–10) for editing / composition. */
  imagePaths: string[];
}

export interface ImageGenResult {
  kind: "image";
  /** Managed asset identifier (safe filename in local image store). */
  assetId?: string;
  mimeType: string;
  /** Legacy inline base64 PNG bytes; omitted when asset-reference mode is active. */
  data?: string;
  filename: string;
  path: string;
  /** On-demand full image URL (Matrix asset endpoint). */
  url: string;
  /** Fast inline preview thumbnail URL (Matrix asset endpoint). */
  thumbnailUrl?: string;
  width: number;
  height: number;
  /** The prompt as the caller wrote it. */
  prompt: string;
  /** The prompt actually fed to FLUX 3 Klein (equals `prompt` when no upsampling ran). */
  finalPrompt?: string;
  /** Whether the PUP prompt upsampler expanded the prompt first. */
  upsampled?: boolean;
  generationTime?: number | null;
}

export interface ImageGenUpsampleResult {
  model: string;
  imageModel: string;
  prompt: string;
  caption: string;
}

const HEALTH_TIMEOUT_MS = 2_500;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

function isLoopbackUrl(urlStr: string): boolean {
  try {
    return LOOPBACK_HOSTS.has(new URL(urlStr).hostname.toLowerCase());
  } catch {
    return false;
  }
}

/**
 * Client for the local image-generation service (`infra/mlx-imagegen/server.py`
 * on :8082, backed by mlx-vlm / FLUX 3 Image Klein).
 *
 * When a shared `MLXSerialQueue` is supplied and the service is loopback-local,
 * generation / edit / upsample calls coordinate through the unified Apple
 * Silicon memory queue (`workload: "imagegen"`, `priority: "interactive-image"`)
 * so FLUX 3 Klein (~16-20 GB) never contends concurrently with `mlx-lm` or
 * background evals. Re-entrant calls from inside an active Chat turn proceed
 * without deadlocking thanks to `MLXSerialQueue`'s AsyncLocalStorage guard.
 */
export class ImageGenProvider {
  private readonly baseUrl: string;
  private readonly isLocalEndpoint: boolean;
  private readonly model: string;
  private readonly timeoutMs: number;
  private readonly assetBasePath: string;
  private readonly mlxQueue?: MLXSerialQueue;
  private lastHealthError: string | undefined;

  constructor(config?: Partial<CoreConfig>, mlxQueue?: MLXSerialQueue) {
    this.baseUrl = (config?.IMAGEGEN_BASE_URL ?? "http://127.0.0.1:8082").replace(/\/+$/, "");
    this.isLocalEndpoint = isLoopbackUrl(this.baseUrl);
    this.model = config?.IMAGEGEN_MODEL ?? "mlx-community/flux-3-image-klein-bf16";
    this.timeoutMs = config?.IMAGEGEN_TIMEOUT_MS ?? 600_000;
    const prefix = (config?.MASTRA_API_PREFIX ?? "/api/mastra").replace(/\/+$/, "");
    this.assetBasePath = `${prefix}/matrix/assets`;
    this.mlxQueue = mlxQueue;
  }

  getInfo(): ImageGenInfo {
    return {
      ok: !this.lastHealthError,
      model: this.model,
      baseUrl: this.baseUrl,
      ...(this.lastHealthError ? { error: this.lastHealthError } : {}),
    };
  }

  /** Probes the service so `/health` can report it without generating. */
  async checkHealth(): Promise<ImageGenInfo> {
    try {
      const response = await fetch(`${this.baseUrl}/health`, {
        signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
      });
      if (!response.ok) {
        this.lastHealthError = `HTTP ${response.status}`;
      } else {
        this.lastHealthError = undefined;
      }
    } catch (err) {
      this.lastHealthError = err instanceof Error ? err.message : String(err);
    }
    return this.getInfo();
  }

  /** Requests the local imagegen service to evict resident weights to free unified memory. */
  async unload(): Promise<{ unloaded: boolean }> {
    try {
      const response = await fetch(`${this.baseUrl}/unload`, {
        method: "POST",
        signal: AbortSignal.timeout(10_000),
      });
      return { unloaded: response.ok };
    } catch {
      return { unloaded: false };
    }
  }

  async generate(request: ImageGenRequest): Promise<ImageGenResult> {
    return this.runGuarded(
      "imagegen:generate",
      () =>
        this.post(
          "/v1/images/generations",
          {
            prompt: request.prompt,
            ...(request.width !== undefined ? { width: request.width } : {}),
            ...(request.height !== undefined ? { height: request.height } : {}),
            ...(request.steps !== undefined ? { steps: request.steps } : {}),
            ...(request.seed !== undefined ? { seed: request.seed } : {}),
            ...(request.upsample !== undefined ? { upsample: request.upsample } : {}),
            ...(request.returnBase64 !== undefined ? { return_base64: request.returnBase64 } : {}),
          },
          request.signal,
        ),
      request.signal,
    );
  }

  async edit(request: ImageGenEditRequest): Promise<ImageGenResult> {
    return this.runGuarded(
      "imagegen:edit",
      () =>
        this.post(
          "/v1/images/edits",
          {
            prompt: request.prompt,
            image_paths: request.imagePaths,
            ...(request.width !== undefined ? { width: request.width } : {}),
            ...(request.height !== undefined ? { height: request.height } : {}),
            ...(request.steps !== undefined ? { steps: request.steps } : {}),
            ...(request.seed !== undefined ? { seed: request.seed } : {}),
            ...(request.upsample !== undefined ? { upsample: request.upsample } : {}),
            ...(request.returnBase64 !== undefined ? { return_base64: request.returnBase64 } : {}),
          },
          request.signal,
        ),
      request.signal,
    );
  }

  /**
   * Expands a short request into the full FLUX 3 Klein caption without
   * generating an image (`/v1/images/upsample` on the local service).
   */
  async upsample(
    prompt: string,
    imagePaths: string[] = [],
    signal?: AbortSignal,
  ): Promise<ImageGenUpsampleResult> {
    return this.runGuarded(
      "imagegen:upsample",
      async () => {
        const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
        const combinedSignal = signal
          ? AbortSignal.any([signal, timeoutSignal])
          : timeoutSignal;
        let response: Response;
        try {
          response = await fetch(`${this.baseUrl}/v1/images/upsample`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ prompt, image_paths: imagePaths }),
            signal: combinedSignal,
          });
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          throw new Error(
            `Local image generation service unreachable (${this.baseUrl}): ${reason}. ` +
              "Start it with infra/scripts/start-all.sh or set IMAGEGEN_BASE_URL.",
          );
        }
        if (!response.ok) {
          let detail = "";
          try {
            detail = await response.text();
          } catch {
            // keep empty
          }
          throw new Error(
            `Prompt upsampling failed (HTTP ${response.status})${detail ? `: ${detail.slice(0, 500)}` : ""}`,
          );
        }
        return (await response.json()) as ImageGenUpsampleResult;
      },
      signal,
    );
  }

  private runGuarded<T>(
    label: string,
    fn: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    if (!this.isLocalEndpoint || !this.mlxQueue) {
      return fn();
    }
    return this.mlxQueue.enqueue(label, fn, {
      priority: "interactive-image",
      workload: "imagegen",
      queueTimeoutMs: this.timeoutMs,
      signal,
    });
  }

  private async post(
    path: string,
    body: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<ImageGenResult> {
    const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
    const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: combinedSignal,
      });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new Error(
        `Local image generation service unreachable (${this.baseUrl}): ${reason}. ` +
          "Start it with infra/scripts/start-all.sh or set IMAGEGEN_BASE_URL.",
      );
    }
    if (!response.ok) {
      let detail = "";
      try {
        detail = await response.text();
      } catch {
        // keep empty
      }
      throw new Error(
        `Image generation failed (HTTP ${response.status})${detail ? `: ${detail.slice(0, 500)}` : ""}`,
      );
    }
    const payload = (await response.json()) as { data?: ImageGenResult[] };
    const result = payload.data?.[0];
    if (!result) {
      throw new Error("Image generation returned no image payload");
    }
    const assetId = result.assetId || result.filename;
    if (assetId) {
      const encoded = encodeURIComponent(assetId);
      return {
        ...result,
        assetId,
        url: `${this.assetBasePath}/${encoded}`,
        thumbnailUrl: `${this.assetBasePath}/${encoded}/thumb`,
      };
    }
    return result;
  }
}
