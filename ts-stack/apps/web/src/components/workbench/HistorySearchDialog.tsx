import { XIcon } from "@matrix-agent/markdown-renderer";
import type { Session } from "@matrix-agent/shared-types";
import { useEffect, useMemo, useRef, useState } from "react";
import { cn } from "../../lib/cn.ts";
import { SearchIcon } from "../icons.tsx";

export interface HistorySearchDialogProps {
  sessions: Session[];
  activeSessionId: string | null;
  onSelectSession: (id: string) => void;
  onClose: () => void;
}

export function HistorySearchDialog({
  sessions,
  activeSessionId,
  onSelectSession,
  onClose,
}: HistorySearchDialogProps) {
  const [query, setQuery] = useState("");
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const results = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return sessions;
    return sessions.filter(
      (s) => (s.title || "").toLowerCase().includes(q) || s.id.toLowerCase().includes(q),
    );
  }, [sessions, query]);

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/45 px-4 pt-[12vh] backdrop-blur-[2px]"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="搜索历史对话"
        className="flex max-h-[70vh] w-full max-w-lg flex-col overflow-hidden rounded-2xl border border-border-strong/80 bg-surface shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2.5 border-b border-border/80 px-4">
          <SearchIcon className="h-4 w-4 shrink-0 text-ink-dim" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索历史对话…"
            className="h-12 min-w-0 flex-1 bg-transparent text-sm text-ink placeholder:text-ink-dim focus:outline-none"
          />
          {query ? (
            <button
              type="button"
              aria-label="清空搜索"
              onClick={() => {
                setQuery("");
                inputRef.current?.focus();
              }}
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg text-ink-dim hover:bg-surface-hover hover:text-ink cursor-pointer"
            >
              <XIcon className="h-3.5 w-3.5" />
            </button>
          ) : (
            <kbd className="shrink-0 rounded-md border border-border px-1.5 py-0.5 font-mono text-[10px] text-ink-dim">
              ESC
            </kbd>
          )}
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto p-2">
          {results.length === 0 ? (
            <div className="px-3 py-8 text-center text-xs text-ink-dim">
              {sessions.length === 0 ? "暂无对话记录" : "未找到匹配的对话"}
            </div>
          ) : (
            <div className="flex flex-col gap-0.5">
              {results.map((session) => {
                const active = session.id === activeSessionId;
                return (
                  <button
                    key={session.id}
                    type="button"
                    onClick={() => {
                      onSelectSession(session.id);
                      onClose();
                    }}
                    className={cn(
                      "flex w-full items-center rounded-xl px-3 py-2 text-left text-[13px] transition-colors cursor-pointer",
                      active
                        ? "bg-surface-active/90 font-medium text-ink"
                        : "text-ink-muted hover:bg-surface-active/75 hover:text-ink",
                    )}
                  >
                    <span className="min-w-0 flex-1 truncate">
                      {session.title || session.id.slice(0, 8)}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
