"use client";

import { cn } from "../../lib/cn.ts";

interface StatusBarProps {
  health: {
    services: {
      mlxLocal: {
        ok: boolean;
        model?: string;
        memoryMb?: number;
        error?: string;
        latencyMs?: number;
      };
    };
  } | null;
  onRefresh?: () => void;
}

/** Formats the resident-memory figure reported by /health (RSS, MB). */
function formatMemory(memoryMb?: number): string {
  if (memoryMb == null) return "";
  if (memoryMb >= 1024) {
    return `${(memoryMb / 1024).toFixed(1)} GB`;
  }
  return `${memoryMb} MB`;
}

/** Shortens a HuggingFace-style model id to its tail segment for display. */
function formatModel(model?: string): string {
  if (!model) return "";
  const tail = model.split("/").pop() ?? model;
  return tail.length > 40 ? `${tail.slice(0, 37)}…` : tail;
}

/**
 * Fixed status bar: shows the local MLX server's online state, the model it
 * hosts, and its resident memory footprint (unified-memory pressure is what
 * kills the generation thread, so this is the signal worth watching).
 */
export function StatusBar({ health, onRefresh }: StatusBarProps) {
  const mlx = health?.services.mlxLocal;
  const online = mlx?.ok ?? false;
  const memory = formatMemory(mlx?.memoryMb);
  const model = formatModel(mlx?.model);

  return (
    <div
      className="flex h-7 shrink-0 items-center gap-3 border-t border-border/60 bg-surface/60 px-3 font-mono text-[11px]"
      role="status"
    >
      <button
        type="button"
        onClick={onRefresh}
        title={
          mlx
            ? `MLX · ${mlx.model ?? "unknown model"}${mlx.latencyMs != null ? ` · ${mlx.latencyMs}ms` : ""}${mlx.error ? ` · ${mlx.error}` : ""}`
            : "等待健康数据…"
        }
        className="flex cursor-pointer items-center gap-1.5 text-ink-muted transition-colors hover:text-ink"
      >
        <span
          className={cn(
            "h-1.5 w-1.5 rounded-full",
            online ? "bg-sage" : "bg-ink-dim",
          )}
        />
        <span className={online ? "text-sage" : "text-ink-dim"}>
          MLX {online ? "online" : "standby"}
        </span>
      </button>

      {model && (
        <span className="max-w-48 truncate text-ink-dim" title={mlx?.model}>
          {model}
        </span>
      )}

      {memory && (
        <span
          className="text-ink-dim"
          title={`mlx_lm.server 进程常驻内存 (RSS)`}
        >
          {memory}
        </span>
      )}

      <span className="ml-auto text-ink-dim">local · :8080</span>
    </div>
  );
}
