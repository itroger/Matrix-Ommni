import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const LOG_DIR = join(homedir(), "Library", "Logs", "matrix-agent");
const REPO_ROOT =
  process.env.MATRIX_REPO_ROOT ?? resolve(import.meta.dir, "../../../../..");

/**
 * Ensures a single-model MLX OpenAI-compatible server is running the requested
 * weights (`mlx_lm.server` for text, `mlx_vlm.server` for vision).
 *
 * These servers can only host one model at a time and ignore the `model` field
 * on requests, so switching models requires restarting the server process.
 * Restarts are serialized in-process and performed by the matching script under
 * `infra/scripts`, which also applies the memory guards.
 */
export interface MlxServerManagerOptions {
  /** PID file name under the shared log dir (e.g. `mlx-lm.pid`). */
  pidFile: string;
  /** Restart script path (e.g. `infra/scripts/restart-mlx.sh`). */
  restartScript: string;
}

export class MlxServerModelManager {
  private readonly pidFile: string;
  private readonly restartScript: string;

  /** Chains restarts so two turns can never swap the server concurrently. */
  private switchChain: Promise<void> = Promise.resolve();

  constructor(options: MlxServerManagerOptions) {
    this.pidFile = join(LOG_DIR, options.pidFile);
    this.restartScript = join(REPO_ROOT, "infra", "scripts", options.restartScript);
  }

  async ensureLoaded(modelId: string): Promise<void> {
    const run = this.switchChain.then(() => this.ensureLoadedInner(modelId));
    // Keep the chain alive even if one switch fails.
    this.switchChain = run.catch(() => {});
    return run;
  }

  /** The model id currently passed to the server's `--model`, if detectable. */
  async readLoadedModel(): Promise<string | null> {
    try {
      const pid = (await readFile(this.pidFile, "utf8")).trim();
      if (!pid) return null;
      const { stdout } = await execFileAsync("ps", ["-o", "command=", "-p", pid], {
        timeout: 5_000,
      });
      const match = stdout.match(/--model\s+(\S+)/);
      return match?.[1] ?? null;
    } catch {
      return null;
    }
  }

  private async ensureLoadedInner(modelId: string): Promise<void> {
    const loaded = await this.readLoadedModel();
    if (loaded === modelId) return;

    try {
      await execFileAsync("/bin/bash", [this.restartScript, modelId], {
        timeout: 240_000,
        maxBuffer: 8 * 1024 * 1024,
      });
    } catch (err) {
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
}

/** Manages the text-only `mlx_lm.server` (:8080). */
export class LocalMlxModelManager extends MlxServerModelManager {
  constructor() {
    super({ pidFile: "mlx-lm.pid", restartScript: "restart-mlx.sh" });
  }
}

/** Manages the vision `mlx_vlm.server` (:8083). */
export class LocalMlxVlmManager extends MlxServerModelManager {
  constructor() {
    super({ pidFile: "mlx-vlm.pid", restartScript: "restart-vlm.sh" });
  }
}
