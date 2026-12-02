"use client";

import type { ConnectionState, HealthStatus } from "@matrix-agent/client-sdk";
import type { Session } from "@matrix-agent/shared-types";
import { cn } from "../../lib/cn.ts";
import { ChatIcon, PlusIcon, SparkIcon, TerminalIcon } from "../icons.tsx";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";

export interface SidebarProps {
  sessions: Session[];
  activeSessionId: string | null;
  connectionState: ConnectionState;
  health: HealthStatus | null;
  mcpCount: number;
  onNewSession: () => void;
  onSelectSession: (id: string) => void;
  onRefresh: () => void;
}

export function Sidebar({
  sessions,
  activeSessionId,
  connectionState,
  health,
  mcpCount,
  onNewSession,
  onSelectSession,
  onRefresh,
}: SidebarProps) {
  const connDot =
    connectionState === "connected"
      ? "bg-sage"
      : connectionState === "reconnecting"
        ? "bg-amber"
        : "bg-ink-dim";

  return (
    <aside className="flex h-full w-64 shrink-0 flex-col border-r border-border bg-sidebar">
      {/* Brand Header */}
      <div className="flex h-13 items-center justify-between border-b border-border px-4">
        <div className="flex items-center gap-2">
          <SparkIcon className="h-4 w-4 text-terracotta" />
          <span className="font-mono text-sm font-semibold tracking-[0.18em] text-ink">
            MATRIX
          </span>
        </div>
        <Button
          variant="secondary"
          size="sm"
          onClick={onNewSession}
          title="New session"
          className="h-7 px-2"
        >
          <PlusIcon className="h-3.5 w-3.5" />
          <span>New</span>
        </Button>
      </div>

      {/* Session List */}
      <div className="flex-1 overflow-y-auto px-2.5 py-3">
        <div className="mb-2 flex items-center justify-between px-2">
          <span className="text-[11px] font-medium uppercase tracking-wider text-ink-dim">
            Sessions
          </span>
          <span className="font-mono text-[11px] text-ink-dim">{sessions.length}</span>
        </div>

        {sessions.length === 0 ? (
          <div className="rounded-lg border border-dashed border-border px-3 py-6 text-center text-xs text-ink-dim">
            No sessions yet. Start typing to create one.
          </div>
        ) : (
          <div className="flex flex-col gap-1">
            {sessions.map((session) => {
              const active = session.id === activeSessionId;
              const isCode = session.mode === "code";
              return (
                <button
                  key={session.id}
                  type="button"
                  onClick={() => onSelectSession(session.id)}
                  className={cn(
                    "group flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors cursor-pointer",
                    active
                      ? "bg-surface text-ink border border-border-strong/70"
                      : "text-ink-muted hover:bg-surface-hover hover:text-ink border border-transparent",
                  )}
                >
                  {isCode ? (
                    <TerminalIcon className="h-3.5 w-3.5 shrink-0 text-amber" />
                  ) : (
                    <ChatIcon className="h-3.5 w-3.5 shrink-0 text-terracotta" />
                  )}
                  <span className="min-w-0 flex-1 truncate text-xs font-medium">
                    {session.title || session.id.slice(0, 8)}
                  </span>
                  <Badge variant={isCode ? "code" : "chat"} className="px-1.5 py-0 text-[10px]">
                    {isCode ? "Code" : "Chat"}
                  </Badge>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* Bottom Live Telemetry */}
      <div className="border-t border-border p-3">
        <button
          type="button"
          onClick={onRefresh}
          className="flex w-full flex-col gap-1.5 rounded-lg border border-border bg-surface/60 px-3 py-2.5 text-left transition-colors hover:border-border-strong hover:bg-surface cursor-pointer"
        >
          <div className="flex items-center justify-between">
            <span className="flex items-center gap-1.5 text-xs font-medium text-ink">
              <span className={cn("h-2 w-2 rounded-full", connDot)} />
              Gateway
            </span>
            <span className="font-mono text-[11px] text-ink-dim">{mcpCount} MCP</span>
          </div>
          <div className="flex items-center justify-between font-mono text-[11px] text-ink-dim">
            <span>PG16: {health?.services.postgres.ok ? "ok" : "offline"}</span>
            <span>MLX: {health?.services.mlxLocal.ok ? "ready" : "standby"}</span>
          </div>
        </button>
      </div>
    </aside>
  );
}
