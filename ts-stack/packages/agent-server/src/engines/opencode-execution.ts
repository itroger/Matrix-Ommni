import type { CoreConfig, ModelRouter, ResolvedModel } from "@matrix-agent/core-infra";
import type { ModelTier, Session } from "@matrix-agent/shared-types";
import type { ModelRef } from "@opencode/client";
import type { LocalMlxModelManager, LocalMlxVlmManager } from "../mlx/model-manager.ts";
import { assertProjectWorkspace } from "../workspace/coding-policy.ts";
import {
  ensureDirectCloudProviderConfig,
  ensureLocalMLXProviderConfig,
  ensureLocalVlmProviderConfig,
} from "./opencode-provider-config.ts";

/**
 * Single owner of OpenCode provider-config synchronization state. Replaces the
 * per-provider boolean flags previously scattered across `OpenCodeV2Engine`.
 */
export class OpenCodeProviderSync {
  private cloudSynced = false;
  private mlxSynced = false;
  private vlmSynced = false;

  constructor(private readonly config: CoreConfig) {}

  async ensureFor(resolved: ResolvedModel): Promise<boolean> {
    if (!resolved.isLocal) {
      if (this.cloudSynced) return true;
      const ok = await ensureDirectCloudProviderConfig(this.config);
      if (ok) this.cloudSynced = true;
      return ok;
    }
    if (resolved.provider === "mlx-vlm") {
      if (this.vlmSynced) return true;
      const ok = await ensureLocalVlmProviderConfig(this.config);
      if (ok) this.vlmSynced = true;
      return ok;
    }
    if (this.mlxSynced) return true;
    const ok = await ensureLocalMLXProviderConfig(this.config);
    if (ok) this.mlxSynced = true;
    return ok;
  }
}

/**
 * Resolves the canonical workspace a delegated or persistent OpenCode turn runs
 * in, reusing Matrix's root allowlist + symlink boundary.
 */
export function resolveOpenCodeWorkspace(session: Session, config: CoreConfig): string {
  return assertProjectWorkspace(
    config,
    session.workspacePath || config.OPENCODE_DEFAULT_WORKSPACE || undefined,
  );
}

/** Maps a Matrix resolved model onto OpenCode's provider/model reference. */
export function toOpenCodeModelSelection(resolved: ResolvedModel): ModelRef {
  if (!resolved.isLocal) return { providerID: "deepseek-direct", id: resolved.modelId };
  return resolved.provider === "mlx-vlm"
    ? { providerID: "mlx-vlm-local", id: resolved.modelId }
    : { providerID: "mlx-local", id: resolved.modelId };
}

export interface OpenCodeModelGuardDeps {
  modelRouter: ModelRouter;
  localModels: LocalMlxModelManager;
  vlmModels: LocalMlxVlmManager;
}

/**
 * Shared local-model loading + hardware-queue guard for persistent and
 * ephemeral OpenCode turns. Cloud turns bypass the local guard entirely.
 */
export async function runOpenCodeWithModel<T>(options: {
  deps: OpenCodeModelGuardDeps;
  resolved: ResolvedModel | undefined;
  session: Session;
  modelTier?: ModelTier;
  signal?: AbortSignal;
  run: () => Promise<T>;
}): Promise<T> {
  const { deps, resolved, session, signal, run } = options;
  if (!resolved?.isLocal) return run();

  const ensureLoaded = async () => {
    if (resolved.provider === "mlx-vlm") {
      await deps.vlmModels.ensureLoaded(resolved.modelId, { signal });
    } else {
      await deps.localModels.ensureLoaded(resolved.modelId, { signal });
    }
  };
  return deps.modelRouter.executeWithGuard(
    resolved,
    `opencode:mlx:${session.id}`,
    async () => {
      await ensureLoaded();
      return run();
    },
    {
      priority: session.mode === "code" ? "interactive-code" : "interactive-chat",
      signal,
    },
  );
}
