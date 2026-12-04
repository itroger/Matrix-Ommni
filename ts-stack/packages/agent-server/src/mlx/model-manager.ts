import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const LOG_DIR = join(homedir(), "Library", "Logs", "matrix-agent");
const PID_FILE = join(LOG_DIR, "mlx-lm.pid");
const REPO_ROOT =
  process.env.MATRIX_REPO_ROOT ?? resolve(import.meta.dir, "../../../../..");
const RESTART_SCRIPT = join(REPO_ROOT, "infra", "scripts", "restart-mlx.sh");

/**
 * Ensures the single `mlx_lm.server` process is running the requested weights.
 *
 * `mlx_lm.server` can only host one model at a time and ignores the `model`
 * field on requests, so switching between the local MLX models (e.g. the fast
 * E4B and the larger 26B) requires restarting the server with the target model.
 * The restart is serialized in-process and performed by
 * `infra/scripts/restart-mlx.sh`, which also applies the memory guards.
 */
export class LocalMlxModelManager {
  /** Chains restarts so two turns can never swap the server concurrently. */
  private switchChain: Promise<void> = Promise.resolve();

  async ensureLoaded(modelId: string): Promise<void> {
    const run = this.switchChain.then(() => this.ensureLoadedInner(modelId));
    // Keep the chain alive even if one switch fails.
    this.switchChain = run.catch(() => {});
    return run;
  }

  /** The model id currently passed to `mlx_lm.server --model`, if detectable. */
  async readLoadedModel(): Promise<string | null> {
    try {
      const pid = (await readFile(PID_FILE, "utf8")).trim();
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
      await execFileAsync("/bin/bash", [RESTART_SCRIPT, modelId], {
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
