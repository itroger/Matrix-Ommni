"use client";

import type { ConnectionState, HealthStatus } from "@matrix-agent/client-sdk";
import type { InteractionMode, Session } from "@matrix-agent/shared-types";
import { useEffect, useMemo, useRef, useState } from "react";
import { cn } from "../../lib/cn.ts";
import {
  ChatIcon,
  MatrixLogoIcon,
  MoreHorizontalIcon,
  PencilIcon,
  PlusIcon,
  PulseIcon,
  SearchIcon,
  SettingsIcon,
  SidebarIcon,
  TerminalIcon,
  TrashIcon,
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
  onRenameSession: (id: string, title: string) => Promise<void>;
  onDeleteSession: (id: string) => Promise<void>;
  onCloseSidebar: () => void;
  onOpenSettings: () => void;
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
  onRenameSession,
  onDeleteSession,
  onCloseSidebar,
  onOpenSettings,
  onRefresh,
}: SidebarProps) {
  const [query, setQuery] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState("");
  const [menuState, setMenuState] = useState<{
    session: Session;
    top: number;
    left: number;
  } | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<Session | null>(null);
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!menuState) return;
    const onMouseDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuState(null);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMenuState(null);
    };
    const onScroll = () => setMenuState(null);
    document.addEventListener("mousedown", onMouseDown);
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [menuState]);

  useEffect(() => {
    if (!deleteTarget) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setDeleteTarget(null);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [deleteTarget]);

  const startRename = (session: Session) => {
    setMenuState(null);
    setEditingId(session.id);
    setEditingTitle(session.title || "");
    requestAnimationFrame(() => {
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    });
  };

  const commitRename = async (session: Session) => {
    const trimmed = editingTitle.trim();
    setEditingId(null);
    if (!trimmed || trimmed === session.title) return;
    await onRenameSession(session.id, trimmed);
  };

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
    <aside className="fixed inset-y-0 left-0 z-40 flex h-full w-[min(85vw,272px)] shrink-0 flex-col border-r border-border bg-sidebar shadow-2xl select-none md:static md:z-auto md:w-[272px] md:shadow-none">
      {/* Top Brand Bar */}
      <div className="flex min-h-13 shrink-0 items-center justify-between px-3.5 pt-[env(safe-area-inset-top)]">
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
                    const isEditing = editingId === session.id;
                    const isMenuOpen = menuState?.session.id === session.id;

                    if (isEditing) {
                      return (
                        <div
                          key={session.id}
                          className="flex items-center gap-2 rounded-xl border border-terracotta/50 bg-surface px-2.5 py-1.5 ring-2 ring-terracotta/15"
                        >
                          <span
                            className={cn(
                              "h-1.5 w-1.5 shrink-0 rounded-full",
                              isCode ? "bg-amber" : "bg-terracotta",
                            )}
                          />
                          <input
                            ref={renameInputRef}
                            type="text"
                            value={editingTitle}
                            onChange={(e) => setEditingTitle(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") {
                                e.preventDefault();
                                void commitRename(session);
                              } else if (e.key === "Escape") {
                                setEditingId(null);
                              }
                            }}
                            onBlur={() => void commitRename(session)}
                            className="min-w-0 flex-1 bg-transparent text-[13px] text-ink focus:outline-none"
                          />
                        </div>
                      );
                    }

                    return (
                      <div
                        key={session.id}
                        role="button"
                        tabIndex={0}
                        aria-current={active ? "true" : undefined}
                        onClick={() => {
                          setMenuState(null);
                          onSelectSession(session.id);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            setMenuState(null);
                            onSelectSession(session.id);
                          }
                        }}
                        className={cn(
                          // Fixed row height: the ⋯ trigger appears on hover
                          // without changing the item's height (no list jitter).
                          "group relative flex h-10 w-full cursor-pointer items-center gap-1.5 rounded-xl px-2.5 py-2 text-left transition-colors",
                          active || isMenuOpen
                            ? "bg-surface-active/90 text-ink font-medium"
                            : "text-ink-muted hover:bg-surface-active/75 hover:text-ink",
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

                        {/* Relative time when idle, cross-faded to the ⋯ trigger
                            on hover — opacity swap keeps the layout static. */}
                        <span
                          className={cn(
                            "shrink-0 font-mono text-[10px] transition-opacity max-md:hidden",
                            isMenuOpen
                              ? "opacity-0"
                              : active
                                ? "text-ink-muted group-hover:opacity-0"
                                : "text-ink-dim group-hover:opacity-0",
                          )}
                        >
                          {formatRelativeTime(session.updatedAt || session.createdAt)}
                        </span>

                        <button
                          type="button"
                          aria-label="更多操作"
                          onClick={(e) => {
                            e.stopPropagation();
                            if (isMenuOpen) {
                              setMenuState(null);
                              return;
                            }
                            const rect = e.currentTarget.getBoundingClientRect();
                            const menuHeight = 88;
                            const top =
                              rect.bottom + 6 + menuHeight > window.innerHeight
                                ? rect.top - menuHeight - 6
                                : rect.bottom + 6;
                            setMenuState({
                              session,
                              top,
                              left: Math.min(rect.right - 144, window.innerWidth - 156),
                            });
                          }}
                          className={cn(
                            "shrink-0 flex h-6 w-6 items-center justify-center rounded-lg text-ink-dim transition-all hover:bg-surface hover:text-ink cursor-pointer",
                            // Always occupies its 24px slot and only fades in on
                            // hover; toggling display would resize the row.
                            isMenuOpen
                              ? "bg-surface text-ink"
                              : "opacity-100 pointer-events-auto md:opacity-0 md:pointer-events-none md:group-hover:opacity-100 md:group-hover:pointer-events-auto",
                          )}
                        >
                          <MoreHorizontalIcon className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Bottom Settings & Runtime Status Icons */}
      <div
        className="flex shrink-0 justify-end gap-1 border-t border-border/80 p-2.5"
        style={{ paddingBottom: "max(0.625rem, env(safe-area-inset-bottom))" }}
      >
        {/* Compact Runtime Status Icon + Hover Popover */}
        <div className="group/runtime relative">
          <button
            type="button"
            onClick={onRefresh}
            title="运行时状态（点击刷新后端健康状态）"
            className="flex h-7 w-7 items-center justify-center rounded-lg text-ink-dim transition-colors hover:bg-surface-hover hover:text-ink cursor-pointer"
          >
            <PulseIcon
              className={cn(
                "h-4 w-4",
                connectionState === "connected" ? "text-sage" : connectionState === "reconnecting" ? "text-amber" : "text-ink-dim",
              )}
            />
          </button>

          {/* Hover-only floating panel with all service statuses */}
          <div
            role="tooltip"
            className="pointer-events-none absolute bottom-full left-0 z-50 mb-2 w-56 rounded-xl border border-border-strong/80 bg-surface p-3 opacity-0 shadow-xl transition-opacity group-hover/runtime:pointer-events-auto group-hover/runtime:opacity-100"
          >
            <div className="mb-2 flex items-center justify-between">
              <span className="text-xs font-medium text-ink">Runtime 服务状态</span>
              <span className="font-mono text-[10px] text-ink-dim">{mcpCount} MCP</span>
            </div>
            <div className="flex flex-col gap-1.5 font-mono text-[10px] text-ink-muted">
              <div className="flex items-center justify-between">
                <span className="flex items-center gap-1.5">
                  <span className={cn("h-1.5 w-1.5 rounded-full", connDot)} />
                  连接
                </span>
                <span className="text-ink-dim">
                  {connectionState === "connected" ? "online" : connectionState === "reconnecting" ? "reconnecting" : "offline"}
                </span>
              </div>
              <div className="flex items-center justify-between">
                <span className="flex items-center gap-1.5">
                  <span
                    className={cn(
                      "h-1.5 w-1.5 rounded-full",
                      health?.services.mlxLocal.ok ? "bg-sage" : "bg-ink-dim",
                    )}
                  />
                  MLX
                </span>
                <span className="text-ink-dim">{health?.services.mlxLocal.ok ? "online" : "standby"}</span>
              </div>
              <div className="flex items-center justify-between">
                <span className="flex items-center gap-1.5">
                  <span
                    className={cn(
                      "h-1.5 w-1.5 rounded-full",
                      health?.services.postgres.ok ? "bg-sage" : "bg-crimson",
                    )}
                  />
                  PG16
                </span>
                <span className="text-ink-dim">{health?.services.postgres.ok ? "online" : "offline"}</span>
              </div>
              <div className="flex items-center justify-between">
                <span className="flex items-center gap-1.5">
                  <span
                    className={cn(
                      "h-1.5 w-1.5 rounded-full",
                      health?.services.opencodeV2?.ok ? "bg-sage" : "bg-ink-dim",
                    )}
                  />
                  OpenCode
                </span>
                <span className="text-ink-dim">
                  {health?.services.opencodeV2?.version ??
                    (health?.services.opencodeV2?.ok ? "on" : "off")}
                </span>
              </div>
              <div className="flex items-center justify-between">
                <span className="flex items-center gap-1.5">
                  <span
                    className={cn(
                      "h-1.5 w-1.5 rounded-full",
                      health?.services.imageGen?.ok ? "bg-sage" : "bg-ink-dim",
                    )}
                  />
                  IMG
                </span>
                <span
                  className="text-ink-dim"
                  title={
                    health?.services.imageGen
                      ? `图像生成 · ${health.services.imageGen.model}${health.services.imageGen.error ? ` · ${health.services.imageGen.error}` : ""}`
                      : "图像生成服务 (infra/mlx-imagegen :8082)"
                  }
                >
                  {health?.services.imageGen?.ok ? "online" : "standby"}
                </span>
              </div>
              <div className="flex items-center justify-between">
                <span className="flex items-center gap-1.5">
                  <span
                    className={cn(
                      "h-1.5 w-1.5 rounded-full",
                      health?.services.embedding?.mode === "neural" ? "bg-sage" : "bg-amber",
                    )}
                  />
                  EMB
                </span>
                <span className="text-ink-dim">
                  {health?.services.embedding?.mode === "neural" ? "online" : "fallback"}
                </span>
              </div>
            </div>
          </div>
        </div>
        <button
          type="button"
          onClick={onOpenSettings}
          title="设置（记忆 / 工作流 / 知识库 / 协作 / 观测 / 日志）"
          className="flex h-7 w-7 items-center justify-center rounded-lg text-ink-dim transition-colors hover:bg-surface-hover hover:text-ink cursor-pointer"
        >
          <SettingsIcon className="h-4 w-4" />
        </button>
      </div>

      {/* Claude-Style Floating Context Menu (Rename / Delete) */}
      {menuState && (
        <div
          ref={menuRef}
          style={{ top: menuState.top, left: menuState.left }}
          className="fixed z-50 w-36 rounded-xl border border-border-strong/80 bg-surface p-1 shadow-xl"
        >
          <button
            type="button"
            onClick={() => startRename(menuState.session)}
            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-xs text-ink transition-colors hover:bg-surface-hover cursor-pointer"
          >
            <PencilIcon className="h-3.5 w-3.5 text-ink-muted" />
            <span>重命名</span>
          </button>
          <div className="my-1 h-px bg-border/80" />
          <button
            type="button"
            onClick={() => {
              const target = menuState.session;
              setMenuState(null);
              setDeleteTarget(target);
            }}
            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-xs text-crimson transition-colors hover:bg-crimson/10 cursor-pointer"
          >
            <TrashIcon className="h-3.5 w-3.5" />
            <span>删除</span>
          </button>
        </div>
      )}

      {/* Claude-Style Centered Delete Confirmation Dialog */}
      {deleteTarget && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 px-4 backdrop-blur-[2px]"
          onClick={() => setDeleteTarget(null)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="delete-session-title"
            className="w-full max-w-sm rounded-2xl border border-border-strong/80 bg-surface p-5 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <h2 id="delete-session-title" className="text-base font-semibold text-ink">
              删除对话？
            </h2>
            <p className="mt-2 text-sm leading-relaxed text-ink-muted">
              确定要删除「
              <span className="font-medium text-ink">
                {deleteTarget.title || deleteTarget.id.slice(0, 8)}
              </span>
              」吗？该对话的所有历史消息将被永久移除，无法恢复。
            </p>
            <div className="mt-5 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setDeleteTarget(null)}
                className="rounded-xl border border-border bg-transparent px-3.5 py-1.5 text-xs font-medium text-ink-muted transition-colors hover:bg-surface-hover hover:text-ink cursor-pointer"
              >
                取消
              </button>
              <button
                type="button"
                onClick={() => {
                  const id = deleteTarget.id;
                  setDeleteTarget(null);
                  void onDeleteSession(id);
                }}
                className="rounded-xl bg-crimson px-3.5 py-1.5 text-xs font-medium text-white transition-opacity hover:opacity-90 cursor-pointer"
              >
                删除
              </button>
            </div>
          </div>
        </div>
      )}
    </aside>
  );
}
