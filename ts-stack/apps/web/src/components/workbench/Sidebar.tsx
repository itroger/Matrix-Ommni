"use client";

import type { ConnectionState, HealthStatus } from "@matrix-agent/client-sdk";
import type { InteractionMode, Session } from "@matrix-agent/shared-types";
import { useMemo, useState } from "react";
import { cn } from "../../lib/cn.ts";
import {
  ChatIcon,
  MatrixLogoIcon,
  PlusIcon,
  SearchIcon,
  SidebarIcon,
  TerminalIcon,
  XIcon,
} from "../icons.tsx";

export interface SidebarProps {
  mode: InteractionMode;
  sessions: Session[];
  activeSessionId: string | null;
  connectionState: ConnectionState;
  health: HealthStatus | null;
  mcpCount: number;
  onSwitchMode: (mode: InteractionMode) => void;
  onNewSession: () => void;
  onSelectSession: (id: string) => void;
  onCloseSidebar: () => void;
  onRefresh: () => void;
}

type TimeBucket = "今天" | "昨天" | "过去 7 天" | "更早";

function getTimeBucket(iso: string): TimeBucket {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "更早";

  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const ts = date.getTime();

  if (ts >= startOfToday) return "今天";
  if (ts >= startOfToday - 86_400_000) return "昨天";
  if (ts >= startOfToday - 7 * 86_400_000) return "过去 7 天";
  return "更早";
}

function formatRelativeTime(iso: string): string {
  const ts = new Date(iso).getTime();
  if (Number.isNaN(ts)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return "刚刚";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 7) return `${diffDay}d`;
  return new Date(iso).toLocaleDateString("zh-CN", { month: "numeric", day: "numeric" });
}

const BUCKET_ORDER: TimeBucket[] = ["今天", "昨天", "过去 7 天", "更早"];

export function Sidebar({
  mode,
  sessions,
  activeSessionId,
  connectionState,
  health,
  mcpCount,
  onSwitchMode,
  onNewSession,
  onSelectSession,
  onCloseSidebar,
  onRefresh,
}: SidebarProps) {
  const [query, setQuery] = useState("");

  const modeSessions = useMemo(
    () => sessions.filter((s) => s.mode === mode),
    [sessions, mode],
  );

  const groupedSessions = useMemo(() => {
    const q = query.trim().toLowerCase();
    const filtered = modeSessions.filter((s) => {
      if (!q) return true;
      return (s.title || "").toLowerCase().includes(q) || s.id.toLowerCase().includes(q);
    });

    const buckets = new Map<TimeBucket, Session[]>();
    for (const s of filtered) {
      const bucket = getTimeBucket(s.updatedAt || s.createdAt);
      const list = buckets.get(bucket) ?? [];
      list.push(s);
      buckets.set(bucket, list);
    }

    return BUCKET_ORDER.filter((b) => (buckets.get(b)?.length ?? 0) > 0).map((bucket) => ({
      bucket,
      items: buckets.get(bucket)!,
    }));
  }, [modeSessions, query]);

  const connDot =
    connectionState === "connected"
      ? "bg-sage"
      : connectionState === "reconnecting"
        ? "bg-amber"
        : "bg-ink-dim";

  return (
    <aside className="flex h-full w-[272px] shrink-0 flex-col border-r border-border bg-sidebar select-none">
      {/* Top Brand Bar */}
      <div className="flex h-13 items-center justify-between px-3.5">
        <div className="flex items-center gap-2">
          <MatrixLogoIcon className="h-5 w-5 shrink-0 text-ink" />
          <span className="font-mono text-xs font-semibold tracking-[0.2em] text-ink">
            MATRIX
          </span>
        </div>

        <button
          type="button"
          onClick={onCloseSidebar}
          className="flex h-7 w-7 items-center justify-center rounded-lg text-ink-dim transition-colors hover:bg-surface-hover hover:text-ink cursor-pointer"
          title="收起侧边栏 (⌘B)"
        >
          <SidebarIcon className="h-4 w-4" />
        </button>
      </div>

      {/* Mode Switcher (Chat | Code), Primary "+ New Chat" Action & Search */}
      <div className="space-y-2 px-3 pb-2">
        {/* Chat / Code Isolated Mode Switcher */}
        <div className="grid grid-cols-2 gap-1 rounded-xl border border-border/80 bg-canvas/70 p-0.5">
          <button
            type="button"
            onClick={() => onSwitchMode("chat")}
            className={cn(
              "inline-flex items-center justify-center gap-1.5 rounded-[9px] py-1.5 text-xs font-medium transition-all cursor-pointer",
              mode === "chat"
                ? "bg-surface text-terracotta shadow-xs border border-border/70"
                : "text-ink-dim hover:text-ink-muted border border-transparent",
            )}
          >
            <ChatIcon className="h-3.5 w-3.5" />
            <span>Chat</span>
          </button>
          <button
            type="button"
            onClick={() => onSwitchMode("code")}
            className={cn(
              "inline-flex items-center justify-center gap-1.5 rounded-[9px] py-1.5 text-xs font-medium transition-all cursor-pointer",
              mode === "code"
                ? "bg-surface text-amber shadow-xs border border-border/70"
                : "text-ink-dim hover:text-ink-muted border border-transparent",
            )}
          >
            <TerminalIcon className="h-3.5 w-3.5" />
            <span>Code</span>
          </button>
        </div>

        <button
          type="button"
          onClick={onNewSession}
          className="flex w-full items-center justify-between rounded-xl border border-border bg-surface px-3 py-2 text-xs font-medium text-ink shadow-2xs transition-all hover:border-border-strong hover:bg-surface-hover cursor-pointer"
        >
          <span className="flex items-center gap-2">
            <span className="flex h-5 w-5 items-center justify-center rounded-full bg-terracotta text-terracotta-fg">
              <PlusIcon className="h-3 w-3" />
            </span>
            <span>{mode === "code" ? "新建 Code 对话" : "新建 Chat 对话"}</span>
          </span>
          <kbd className="font-mono text-[10px] text-ink-dim">⌘N</kbd>
        </button>

        {/* Search Input */}
        <div className="relative flex items-center">
          <SearchIcon className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-ink-dim" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={mode === "code" ? "搜索 Code 历史..." : "搜索 Chat 历史..."}
            className="h-8 w-full rounded-xl border border-border/80 bg-canvas/60 pl-8 pr-7 text-xs text-ink placeholder:text-ink-dim focus:border-border-strong focus:bg-surface focus:outline-none"
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery("")}
              className="absolute right-2 text-ink-dim hover:text-ink cursor-pointer"
            >
              <XIcon className="h-3 w-3" />
            </button>
          )}
        </div>
      </div>

      {/* Time-Grouped Conversation History (Current Mode Only) */}
      <div className="flex-1 overflow-y-auto px-2.5 py-2">
        {groupedSessions.length === 0 ? (
          <div className="px-3 py-8 text-center text-xs text-ink-dim">
            {modeSessions.length === 0
              ? `暂无 ${mode === "code" ? "Code" : "Chat"} 对话记录`
              : "未找到匹配的对话"}
          </div>
        ) : (
          <div className="space-y-4">
            {groupedSessions.map((group) => (
              <div key={group.bucket}>
                <div className="mb-1 px-2.5 text-[11px] font-medium text-ink-dim">
                  {group.bucket}
                </div>
                <div className="flex flex-col gap-0.5">
                  {group.items.map((session) => {
                    const active = session.id === activeSessionId;
                    const isCode = session.mode === "code";
                    return (
                      <button
                        key={session.id}
                        type="button"
                        onClick={() => onSelectSession(session.id)}
                        className={cn(
                          "group flex w-full items-center gap-2 rounded-xl px-2.5 py-2 text-left transition-colors cursor-pointer",
                          active
                            ? "bg-surface-active/90 text-ink font-medium"
                            : "text-ink-muted hover:bg-surface-hover/80 hover:text-ink",
                        )}
                      >
                        <span
                          className={cn(
                            "h-1.5 w-1.5 shrink-0 rounded-full",
                            isCode ? "bg-amber" : "bg-terracotta",
                          )}
                          title={isCode ? "Code" : "Chat"}
                        />
                        <span className="min-w-0 flex-1 truncate text-[13px]">
                          {session.title || session.id.slice(0, 8)}
                        </span>
                        <span
                          className={cn(
                            "shrink-0 font-mono text-[10px] transition-opacity",
                            active
                              ? "text-ink-muted opacity-100"
                              : "text-ink-dim opacity-0 group-hover:opacity-100",
                          )}
                        >
                          {formatRelativeTime(session.updatedAt || session.createdAt)}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Bottom Compact Runtime Telemetry Pill */}
      <div className="border-t border-border/80 p-2.5">
        <button
          type="button"
          onClick={onRefresh}
          title="点击刷新后端健康状态"
          className="flex w-full flex-col gap-1 rounded-xl border border-border/80 bg-surface/60 px-3 py-2 text-left transition-colors hover:border-border-strong hover:bg-surface cursor-pointer"
        >
          <div className="flex items-center justify-between">
            <span className="flex items-center gap-1.5 text-xs font-medium text-ink">
              <span className={cn("h-2 w-2 rounded-full", connDot)} />
              <span>Runtime</span>
            </span>
            <span className="font-mono text-[10px] text-ink-dim">{mcpCount} MCP</span>
          </div>
          <div className="flex items-center justify-between font-mono text-[10px] text-ink-dim">
            <span>MLX: {health?.services.mlxLocal.ok ? "online" : "standby"}</span>
            <span>PG16: {health?.services.postgres.ok ? "online" : "offline"}</span>
          </div>
        </button>
      </div>
    </aside>
  );
}
