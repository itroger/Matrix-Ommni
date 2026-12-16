import type { OmniClient } from "@matrix-agent/client-sdk";
import { RefreshIcon } from "@matrix-agent/markdown-renderer";
import type { MemorySearchHit } from "@matrix-agent/shared-types";
import { useCallback, useEffect, useRef, useState } from "react";
import { SearchIcon } from "../../icons.tsx";
import { Badge } from "../../ui/badge.tsx";
import { Button } from "../../ui/button.tsx";

// =============================================================================
// 1. Memory Panel (Working Memory + pgvector Semantic Recall)
// =============================================================================

export function MemoryPanel({ client }: { client: OmniClient }) {
  const [workingMemory, setWorkingMemory] = useState("");
  const [loadingProfile, setLoadingProfile] = useState(true);
  const [savingProfile, setSavingProfile] = useState(false);
  const [saveMessage, setSaveMessage] = useState<string | null>(null);

  const [query, setQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [hits, setHits] = useState<MemorySearchHit[]>([]);
  const [searchedOnce, setSearchedOnce] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const saveMessageTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (saveMessageTimerRef.current) clearTimeout(saveMessageTimerRef.current);
    };
  }, []);

  const loadWorkingMemory = useCallback(async () => {
    setLoadingProfile(true);
    setError(null);
    try {
      const content = await client.getWorkingMemory();
      setWorkingMemory(content);
    } catch (err) {
      setError(err instanceof Error ? err.message : "加载 Working Memory 失败");
    } finally {
      setLoadingProfile(false);
    }
  }, [client]);

  useEffect(() => {
    void loadWorkingMemory();
  }, [loadWorkingMemory]);

  const handleSave = async () => {
    setSavingProfile(true);
    setSaveMessage(null);
    setError(null);
    try {
      await client.updateWorkingMemory(workingMemory);
      setSaveMessage("已同步至 PostgreSQL");
      if (saveMessageTimerRef.current) clearTimeout(saveMessageTimerRef.current);
      saveMessageTimerRef.current = setTimeout(() => {
        saveMessageTimerRef.current = null;
        setSaveMessage(null);
      }, 2500);
    } catch (err) {
      setError(err instanceof Error ? err.message : "保存失败");
    } finally {
      setSavingProfile(false);
    }
  };

  const handleSearch = async () => {
    const trimmed = query.trim();
    if (!trimmed) return;
    setSearching(true);
    setError(null);
    try {
      const results = await client.searchMemories(trimmed, 8);
      setHits(results);
      setSearchedOnce(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "语义检索失败");
    } finally {
      setSearching(false);
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-3.5">
      {error && (
        <div className="rounded-lg border border-crimson/30 bg-crimson/10 px-3 py-2 text-xs text-crimson">
          {error}
        </div>
      )}

      {/* Working Memory Editor */}
      <section className="rounded-xl border border-border bg-surface p-3">
        <div className="mb-2 flex items-center justify-between gap-2">
          <div>
            <h3 className="text-xs font-semibold text-ink">Working Memory（持久化用户画像）</h3>
            <p className="mt-0.5 text-[11px] text-ink-dim">
              跨会话自动注入 Mastra Chat 上下文，支持 Markdown 编辑
            </p>
          </div>
          <div className="flex items-center gap-1.5">
            {saveMessage && (
              <span className="font-mono text-[10px] text-sage">{saveMessage}</span>
            )}
            <Button
              variant="ghost"
              size="icon"
              onClick={() => void loadWorkingMemory()}
              title="重新加载"
            >
              <RefreshIcon className="h-3.5 w-3.5" />
            </Button>
            <Button
              variant="primary"
              size="sm"
              disabled={savingProfile || loadingProfile}
              onClick={() => void handleSave()}
            >
              {savingProfile ? "保存中..." : "保存"}
            </Button>
          </div>
        </div>

        <textarea
          value={workingMemory}
          onChange={(e) => setWorkingMemory(e.target.value)}
          disabled={loadingProfile}
          rows={7}
          placeholder="例如：&#10;- 姓名：Roger&#10;- 技术栈：Swift 6, TypeScript, Next.js&#10;- 偏好：回答简洁、直接给出可运行代码"
          className="w-full resize-y rounded-lg border border-border bg-canvas px-2.5 py-2 font-mono text-xs leading-relaxed text-ink outline-none focus:border-amber/60"
        />
      </section>

      {/* pgvector Semantic Recall Search */}
      <section className="rounded-xl border border-border bg-surface p-3">
        <h3 className="text-xs font-semibold text-ink">pgvector 长期记忆语义检索</h3>
        <p className="mt-0.5 text-[11px] text-ink-dim">
          2304 维余弦相似度跨会话召回历史事实与决策
        </p>

        <div className="mt-2.5 flex items-center gap-1.5">
          <div className="relative flex-1">
            <SearchIcon className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-ink-dim" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void handleSearch();
              }}
              placeholder="输入关键词或自然语言查询..."
              className="w-full rounded-lg border border-border bg-canvas py-1.5 pl-8 pr-2.5 text-xs text-ink outline-none focus:border-amber/60"
            />
          </div>
          <Button
            variant="outline"
            size="sm"
            disabled={searching || !query.trim()}
            onClick={() => void handleSearch()}
          >
            {searching ? "检索中" : "检索"}
          </Button>
        </div>

        <div className="mt-3 space-y-2">
          {hits.map((hit) => (
            <div
              key={hit.id}
              className="rounded-lg border border-border bg-canvas/70 px-2.5 py-2"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <Badge variant="muted">{hit.role}</Badge>
                  {hit.threadTitle && (
                    <span className="truncate font-mono text-[10px] text-ink-dim">
                      {hit.threadTitle}
                    </span>
                  )}
                </div>
              </div>
              <p className="mt-1.5 whitespace-pre-wrap text-xs leading-relaxed text-ink">
                {hit.content}
              </p>
            </div>
          ))}
          {searchedOnce && hits.length === 0 && !searching && (
            <div className="py-4 text-center text-xs text-ink-dim">
              未匹配到相关长期记忆
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
