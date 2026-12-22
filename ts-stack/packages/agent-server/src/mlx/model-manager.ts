import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { localServiceRoot } from "@matrix-agent/core-infra";

const execFileAsync = promisify(execFile);

const LOG_DIR = join(homedir(), "Library", "Logs", "matrix-agent");
const REPO_ROOT = process.env.MATRIX_REPO_ROOT ?? resolve(import.meta.dir, "../../../../..");

/**
 * A process younger than this is assumed to possibly still be loading weights,
 * so it gets the full generation readiness probe; older processes are assumed
 * ready (probing every turn would cost seconds of extra latency per message).
 */
const PROCESS_YOUNG_MS = 150_000;
/** Short TTL for skipping redundant readiness probes on rapid consecutive turns. */
const DEFAULT_VERIFIED_TTL_MS = 15_000;

/**
 * Ensures a single-model MLX OpenAI-compatible server is running the requested
 * weights (`mlx-swift-server text` for text, `vlm` for vision).
 *
 * These servers can only host one model at a time and ignore the `model` field
 * on requests, so switching models requires restarting the server process.
 * Restarts are serialized in-process, deduplicated for identical concurrent
 * target models, and performed by the matching script under `infra/scripts`.
 */
export interface MlxServerManagerOptions {
  /** PID file name under the shared log dir (e.g. `mlx-lm.pid`). */
  pidFile: string;
  /** Restart script path (e.g. `infra/scripts/restart-mlx.sh`). */
  restartScript: string;
  /** OpenAI-compatible base URL (ending in `/v1`) used for readiness probes. */
  baseUrl?: string;
  /** How long to wait for weights to finish loading before failing the switch. */
  readyTimeoutMs?: number;
  /** TTL during which a recently verified loaded model skips redundant probes. */
  verifiedTtlMs?: number;
}

export interface MlxServerManagerStatus {
  activeModelId: string | null;
  lastUsedAt: number | null;
  idleMs: number | null;
  switchingTo: string | null;
  switchCount: number;
  dedupedCount: number;
}

export class MlxServerModelManager {
  private readonly pidFile: string;
  private readonly restartScript: string;
  protected readonly baseUrl?: string;
  protected readonly readyTimeoutMs: number;
  private readonly verifiedTtlMs: number;

  /** Chains restarts so two turns can never swap the server concurrently. */
  private switchChain: Promise<void> = Promise.resolve();
  /** Coalesces concurrent requests targeting the same model id. */
  private inFlightSwitch: { modelId: string; promise: Promise<void> } | null = null;
  private lastVerified: { modelId: string; at: number } | null = null;
  private activeModelId: string | null = null;
  private lastUsedAt: number | null = null;
  private switchCount = 0;
  private dedupedCount = 0;

  constructor(options: MlxServerManagerOptions) {
    this.pidFile = join(LOG_DIR, options.pidFile);
    this.restartScript = join(REPO_ROOT, "infra", "scripts", options.restartScript);
    this.baseUrl = options.baseUrl?.replace(/\/+$/, "");
    this.readyTimeoutMs = options.readyTimeoutMs ?? 180_000;
    this.verifiedTtlMs = options.verifiedTtlMs ?? DEFAULT_VERIFIED_TTL_MS;
  }

  getStatus(): MlxServerManagerStatus {
    const now = Date.now();
    return {
      activeModelId: this.activeModelId,
      lastUsedAt: this.lastUsedAt,
      idleMs: this.lastUsedAt !== null ? Math.max(0, now - this.lastUsedAt) : null,
      switchingTo: this.inFlightSwitch?.modelId ?? null,
      switchCount: this.switchCount,
      dedupedCount: this.dedupedCount,
    };
  }

  markUnloaded(): void {
    this.activeModelId = null;
    this.lastUsedAt = null;
    this.lastVerified = null;
  }

  /** Marks the current resident model as actively used (resets idle timer). */
  touch(modelId?: string): void {
    if (modelId) this.activeModelId = modelId;
    this.lastUsedAt = Date.now();
  }

  async ensureLoaded(modelId: string, options?: { signal?: AbortSignal }): Promise<void> {
    if (options?.signal?.aborted) {
      throw new Error(`Model load for "${modelId}" aborted before start`);
    }

    if (this.baseUrl && !localServiceRoot(this.baseUrl)) return;

    // Fast path: recently verified same model with no switch in flight.
    if (
      !this.inFlightSwitch &&
      this.lastVerified &&
      this.lastVerified.modelId === modelId &&
      Date.now() - this.lastVerified.at < this.verifiedTtlMs
    ) {
      this.touch(modelId);
      this.dedupedCount += 1;
      return;
    }

    // Deduplicate concurrent loads targeting the exact same model.
    if (this.inFlightSwitch && this.inFlightSwitch.modelId === modelId) {
      this.dedupedCount += 1;
      return this.awaitWithSignal(this.inFlightSwitch.promise, modelId, options?.signal);
    }

    const run = this.switchChain.then(() => this.ensureLoadedInner(modelId, options?.signal));
    this.inFlightSwitch = { modelId, promise: run };
    // Keep the chain alive even if one switch fails.
    this.switchChain = run
      .catch(() => {})
      .finally(() => {
        if (this.inFlightSwitch?.promise === run) {
          this.inFlightSwitch = null;
        }
      });

    return this.awaitWithSignal(run, modelId, options?.signal);
  }

  /**
   * Releases an idle local server process to reclaim Apple Silicon unified
   * memory when no requests have touched it for `idleMs`.
   */
  async releaseIfIdle(idleMs: number): Promise<boolean> {
    if (idleMs <= 0) return false;
    if (this.inFlightSwitch) return false;
    if (this.lastUsedAt === null) return false;
    if (Date.now() - this.lastUsedAt < idleMs) return false;

    const pid = await this.readPid();
    if (!pid || !/^\d+$/.test(pid)) {
      this.activeModelId = null;
      this.lastVerified = null;
      return false;
    }

    try {
      process.kill(Number(pid), "SIGTERM");
      this.activeModelId = null;
      this.lastVerified = null;
      this.lastUsedAt = null;
      return true;
    } catch {
      return false;
    }
  }

  /** The model id currently passed to the server's `--model`, if detectable. */
  async readLoadedModel(): Promise<string | null> {
    const pid = await this.readPid();
    if (!pid) return null;
    try {
      const { stdout } = await execFileAsync("ps", ["-o", "command=", "-p", pid], {
        timeout: 5_000,
      });
      const match = stdout.match(/--model\s+(\S+)/);
      return match?.[1] ?? null;
    } catch {
      return null;
    }
  }

  protected async restartServer(modelId: string): Promise<void> {
    await execFileAsync("/bin/bash", [this.restartScript, modelId], {
      // Large weights (26B) can take a couple of minutes to stream + load,
      // and the script now waits for a real generation before exiting.
      timeout: 360_000,
      maxBuffer: 8 * 1024 * 1024,
    });
  }

  private async ensureLoadedInner(modelId: string, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      throw new Error(`Model load for "${modelId}" aborted`);
    }

    const loaded = await this.readLoadedModel();
    if (loaded !== modelId) {
      try {
        await this.restartServer(modelId);
        this.switchCount += 1;
      } catch (err) {
        this.lastVerified = null;
        const detail =
          err && typeof err === "object" && "stderr" in err
            ? String((err as { stderr?: unknown }).stderr ?? "").trim()
            : "";
        throw new Error(
          `Failed to load local MLX model "${modelId}"` +
            (detail ? `: ${detail}` : `: ${err instanceof Error ? err.message : String(err)}`),
        );
      }
    }

    // `GET /v1/models` answers 200 while weights are still loading and chat
    // completions fail with 503, so verify actual readiness before handing
    // the turn to the server.
    await this.waitForReady(modelId, signal);
    this.lastVerified = { modelId, at: Date.now() };
    this.touch(modelId);
  }

  private awaitWithSignal(
    promise: Promise<void>,
    modelId: string,
    signal?: AbortSignal,
  ): Promise<void> {
    if (!signal) return promise;
    if (signal.aborted) {
      return Promise.reject(new Error(`Model load for "${modelId}" aborted`));
    }
    return new Promise<void>((resolvePromise, rejectPromise) => {
      const onAbort = () => rejectPromise(new Error(`Model load for "${modelId}" aborted`));
      signal.addEventListener("abort", onAbort, { once: true });
      promise.then(
        () => {
          signal.removeEventListener("abort", onAbort);
          resolvePromise();
        },
        (err) => {
          signal.removeEventListener("abort", onAbort);
          rejectPromise(err);
        },
      );
    });
  }

  /**
   * Cheap readiness signal for the hosted model. Subclasses override with
   * server-specific signals (`loaded` flags, generation probes).
   */
  protected async isReady(_modelId: string): Promise<boolean> {
    return true;
  }

  private async waitForReady(modelId: string, signal?: AbortSignal): Promise<void> {
    const deadline = Date.now() + this.readyTimeoutMs;
    for (;;) {
      if (signal?.aborted) {
        throw new Error(`Model load for "${modelId}" aborted while waiting for readiness`);
      }
      if (await this.isReady(modelId)) return;
      if (Date.now() >= deadline) {
        throw new Error(
          `Local MLX server did not become ready for "${modelId}" within ${Math.round(this.readyTimeoutMs / 1000)}s` +
            " (still loading weights?). Check ~/Library/Logs/matrix-agent/.",
        );
      }
      await new Promise<void>((resolveSleep) => {
        const timer = setTimeout(resolveSleep, 2_000);
        if (signal) {
          const onAbort = () => {
            clearTimeout(timer);
            resolveSleep();
          };
          signal.addEventListener("abort", onAbort, { once: true });
        }
      });
    }
  }

  /**
   * Tiny generation probe: HTTP 200 means the server can actually generate.
   * The `model` field is included because the server's request schema
   * requires it (omitting it yields a 422 before any generation happens).
   */
  protected async probeGeneration(modelId: string): Promise<boolean> {
    if (!this.baseUrl) return true;
    try {
      const res = await fetch(`${this.baseUrl}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: modelId,
          messages: [{ role: "user", content: "ping" }],
          max_tokens: 1,
        }),
        signal: AbortSignal.timeout(30_000),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  /** Elapsed ms since the server process started, or null if unknown. */
  protected async processAgeMs(): Promise<number | null> {
    const pid = await this.readPid();
    if (!pid) return null;
    try {
      const { stdout } = await execFileAsync("ps", ["-o", "etime=", "-p", pid], {
        timeout: 5_000,
      });
      return parseEtimeToMs(stdout.trim());
    } catch {
      return null;
    }
  }

  private async readPid(): Promise<string | null> {
    try {
      const pid = (await readFile(this.pidFile, "utf8")).trim();
      return pid || null;
    } catch {
      return null;
    }
  }
}

/** Manages the native MLX Swift text server (:8081). */
export class LocalMlxModelManager extends MlxServerModelManager {
  constructor(baseUrl = "http://127.0.0.1:8081/v1") {
    super({ pidFile: "mlx-lm.pid", restartScript: "restart-mlx.sh", baseUrl });
  }

  /**
   * Falls back to a process-age heuristic when `/v1/models` omits the `loaded` flag, so use the process
   * age as the cheap gate: a recently (re)started process may still be loading
   * weights and gets the full generation probe; long-running processes are
   * assumed ready so normal turns pay no extra latency.
   */
  protected override async isReady(_modelId: string): Promise<boolean> {
    const age = await this.processAgeMs();
    if (age === null) return true; // PID unknown: nothing better to check.
    if (age > PROCESS_YOUNG_MS) return true;
    return this.probeGeneration(_modelId);
  }
}

/** Manages the native MLX Swift VLM server (:8082). */
export class LocalMlxVlmManager extends MlxServerModelManager {
  constructor(baseUrl = "http://127.0.0.1:8082/v1") {
    super({
      pidFile: "mlx-vlm.pid",
      restartScript: "restart-vlm.sh",
      baseUrl,
      // Vision weights are smaller than the 26B text model; 3 minutes is a
      // comfortable budget including a cold HF cache check.
      readyTimeoutMs: 180_000,
    });
  }

  /**
   * The MLX Swift server reports a per-model `loaded` flag on `GET /v1/models`
   * (200 even while loading), which is an instant readiness signal with no
   * generation cost. Falls back to the process-age heuristic when the server
   * build does not include the flag.
   */
  protected override async isReady(modelId: string): Promise<boolean> {
    if (this.baseUrl) {
      try {
        const res = await fetch(`${this.baseUrl}/models`, {
          signal: AbortSignal.timeout(5_000),
        });
        if (res.ok) {
          const data = (await res.json()) as {
            data?: Array<{ id?: string; loaded?: boolean }>;
          };
          const entry = data.data?.find((m) => m.id === modelId);
          if (entry && typeof entry.loaded === "boolean") {
            // After /unload Swift reloads lazily on the next generation.
            return entry.loaded || this.probeGeneration(modelId);
          }
        }
      } catch {
        // fall through to the process-age heuristic
      }
    }
    const age = await this.processAgeMs();
    if (age === null || age > PROCESS_YOUNG_MS) return true;
    return this.probeGeneration(modelId);
  }
}

/**
 * Parses `ps -o etime=` output ("MM:SS", "HH:MM:SS" or "D-HH:MM:SS") to ms.
 */
export function parseEtimeToMs(etime: string): number | null {
  const trimmed = etime.trim();
  const match = trimmed.match(/^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/);
  if (!match) return null;
  const [, days, hours, minutes, seconds] = match;
  if (days !== undefined && hours === undefined) return null;
  const totalSeconds =
    (days ? Number(days) * 86_400 : 0) +
    (hours ? Number(hours) * 3_600 : 0) +
    Number(minutes) * 60 +
    Number(seconds);
  return totalSeconds * 1_000;
}
