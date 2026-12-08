import type { CoreConfig } from "../config.ts";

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
}

export interface ImageGenEditRequest extends ImageGenRequest {
  /** Absolute paths of reference images (1–10) for editing / composition. */
  imagePaths: string[];
}

export interface ImageGenResult {
  kind: "image";
  mimeType: string;
  /** Base64 PNG bytes; lets tool results render inline without a second fetch. */
  data?: string;
  filename: string;
  path: string;
  url: string;
  width: number;
  height: number;
  prompt: string;
  generationTime?: number | null;
}

const HEALTH_TIMEOUT_MS = 2_500;

/**
 * Client for the local image-generation service (`infra/mlx-imagegen/server.py`
 * on :8082, backed by mflux / FLUX 3 Image Klein). Follows the EmbeddingProvider
 * pattern: a small loopback HTTP client with its own config namespace, entirely
 * separate from the chat ModelRouter.
 *
 * The service serializes generations internally (single-flight lock), so
 * concurrent calls simply queue; the generous IMAGEGEN_TIMEOUT_MS budget covers
 * both the model load (~20 GB of weights) and the 16-step sampling.
 */
export class ImageGenProvider {
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly timeoutMs: number;
  private lastHealthError: string | undefined;

  constructor(config?: Partial<CoreConfig>) {
    this.baseUrl = (config?.IMAGEGEN_BASE_URL ?? "http://127.0.0.1:8082").replace(/\/+$/, "");
    this.model = config?.IMAGEGEN_MODEL ?? "mlx-community/flux-3-image-klein-bf16";
    this.timeoutMs = config?.IMAGEGEN_TIMEOUT_MS ?? 600_000;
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

  async generate(request: ImageGenRequest): Promise<ImageGenResult> {
    return this.post("/v1/images/generations", {
      prompt: request.prompt,
      ...(request.width !== undefined ? { width: request.width } : {}),
      ...(request.height !== undefined ? { height: request.height } : {}),
      ...(request.steps !== undefined ? { steps: request.steps } : {}),
      ...(request.seed !== undefined ? { seed: request.seed } : {}),
    });
  }

  async edit(request: ImageGenEditRequest): Promise<ImageGenResult> {
    return this.post("/v1/images/edits", {
      prompt: request.prompt,
      image_paths: request.imagePaths,
      ...(request.width !== undefined ? { width: request.width } : {}),
      ...(request.height !== undefined ? { height: request.height } : {}),
      ...(request.steps !== undefined ? { steps: request.steps } : {}),
      ...(request.seed !== undefined ? { seed: request.seed } : {}),
    });
  }

  private async post(path: string, body: Record<string, unknown>): Promise<ImageGenResult> {
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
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
    return result;
  }
}
