import type { OmniClient } from "@matrix-agent/client-sdk";
import { RefreshIcon } from "@matrix-agent/markdown-renderer";
import type {
  RagDocumentSummary,
  RagSearchHit,
  RagStats,
} from "@matrix-agent/shared-types";
import { useCallback, useEffect, useState } from "react";
import { FolderIcon, SearchIcon, TrashIcon } from "../../icons.tsx";
import { Badge } from "../../ui/badge.tsx";
import { Button } from "../../ui/button.tsx";

// =============================================================================
// 3. RAG Knowledge Base Panel (@mastra/rag + pgvector)
// =============================================================================

export function RagPanel({
  client,
  onPickFolder,
}: {
  client: OmniClient;
  onPickFolder: () => Promise<{ path: string | null; cancelled: boolean }>;
}) {
  const [stats, setStats] = useState<RagStats>({ documentCount: 0, chunkCount: 0 });
  const [documents, setDocuments] = useState<RagDocumentSummary[]>([]);
  const [loading, setLoading] = useState(true);

  const [pathInput, setPathInput] = useState("");
  const [ingesting, setIngesting] = useState(false);
  const [ingestBanner, setIngestBanner] = useState<string | null>(null);

  const [showTextForm, setShowTextForm] = useState(false);
  const [noteTitle, setNoteTitle] = useState("");
  const [noteContent, setNoteContent] = useState("");

  const [searchQuery, setSearchQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [searchResults, setSearchResults] = useState<RagSearchHit[]>([]);
  const [searchedOnce, setSearchedOnce] = useState(false);

  const [error, setError] = useState<string | null>(null);

  const loadDocuments = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await client.listRagDocuments(100);
      setStats(data.stats);
      setDocuments(data.documents);
    } catch (err) {
      setError(err instanceof Error ? err.message : "加载知识库失败");
    } finally {
      setLoading(false);
    }
  }, [client]);

  useEffect(() => {
    void loadDocuments();
  }, [loadDocuments]);

  const handlePickAndSet = async () => {
    try {
      const res = await onPickFolder();
      if (!res.cancelled && res.path) {
        setPathInput(res.path);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "打开文件夹选择器失败");
    }
  };

  const handleIngestPath = async () => {
    const trimmed = pathInput.trim();
    if (!trimmed) return;
    setIngesting(true);
    setIngestBanner(null);
    setError(null);
    try {
      const res = await client.ingestRagPath({ path: trimmed, recursive: true, maxFiles: 60 });
      setIngestBanner(
        `入库完成：新增/更新 ${res.indexedCount} 篇，跳过 ${res.skippedCount} 篇，共 ${res.totalChunks} 个切片`,
      );
      await loadDocuments();
    } catch (err) {
      setError(err instanceof Error ? err.message : "导入路径失败");
    } finally {
      setIngesting(false);
    }
  };

  const handleIngestText = async () => {
    if (!noteContent.trim()) return;
    setIngesting(true);
    setIngestBanner(null);
    setError(null);
    try {
      const res = await client.ingestRagText({
        title: noteTitle.trim() || "快速笔记",
        content: noteContent,
        docType: "markdown",
      });
      setIngestBanner(
        res.skipped
          ? `内容未变化，已跳过（${res.chunkCount} 切片）`
          : `已入库「${res.document.title}」（${res.chunkCount} 切片）`,
      );
      setNoteTitle("");
      setNoteContent("");
      setShowTextForm(false);
      await loadDocuments();
    } catch (err) {
      setError(err instanceof Error ? err.message : "文本入库失败");
    } finally {
      setIngesting(false);
    }
  };

  const handleQuery = async () => {
    const trimmed = searchQuery.trim();
    if (!trimmed) return;
    setSearching(true);
    setError(null);
    try {
      const res = await client.queryRag({ query: trimmed, topK: 5 });
      setSearchResults(res.results);
      setSearchedOnce(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "知识库检索失败");
    } finally {
      setSearching(false);
    }
  };

  const handleDelete = async (id: string) => {
    setError(null);
    try {
      await client.deleteRagDocument(id);
      await loadDocuments();
    } catch (err) {
      setError(err instanceof Error ? err.message : "删除文档失败");
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto p-3.5">
      {error && (
        <div className="rounded-lg border border-crimson/30 bg-crimson/10 px-3 py-2 text-xs text-crimson">
          {error}
        </div>
      )}

      {/* Stats + Ingest Card */}
      <section className="rounded-xl border border-border bg-surface p-3">
        <div className="flex items-center justify-between gap-2">
          <div>
            <h3 className="text-xs font-semibold text-ink">本地知识库（@mastra/rag）</h3>
            <p className="mt-0.5 font-mono text-[11px] text-ink-dim">
              {stats.documentCount} 篇文档 · {stats.chunkCount} 个 pgvector 切片
            </p>
          </div>
          <div className="flex items-center gap-1">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setShowTextForm((v) => !v)}
            >
              {showTextForm ? "收起文本" : "+ 录入文本"}
            </Button>
            <Button
              variant="ghost"
              size="icon"
              onClick={() => void loadDocuments()}
              title="刷新文档列表"
            >
              <RefreshIcon className="h-3.5 w-3.5" />
            </Button>
          </div>
        </div>

        <div className="mt-2.5 flex items-center gap-1.5">
          <input
            type="text"
            value={pathInput}
            onChange={(e) => setPathInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void handleIngestPath();
            }}
            placeholder="输入本地文件或目录绝对路径..."
            className="min-w-0 flex-1 rounded-lg border border-border bg-canvas px-2.5 py-1.5 font-mono text-xs text-ink outline-none focus:border-amber/60"
          />
          <Button
            variant="outline"
            size="icon"
            onClick={() => void handlePickAndSet()}
            title="在 Finder 中选择文件夹"
          >
            <FolderIcon className="h-3.5 w-3.5" />
          </Button>
          <Button
            variant="primary"
            size="sm"
            disabled={ingesting || !pathInput.trim()}
            onClick={() => void handleIngestPath()}
          >
            {ingesting ? "索引中..." : "入库"}
          </Button>
        </div>

        {showTextForm && (
          <div className="mt-2.5 space-y-2 rounded-lg border border-border bg-canvas/70 p-2.5">
            <input
              type="text"
              value={noteTitle}
              onChange={(e) => setNoteTitle(e.target.value)}
              placeholder="文档标题（如：项目架构约定）"
              className="w-full rounded-md border border-border bg-surface px-2.5 py-1.5 text-xs text-ink outline-none focus:border-amber/60"
            />
            <textarea
              value={noteContent}
              onChange={(e) => setNoteContent(e.target.value)}
              rows={4}
              placeholder="粘贴 Markdown 或纯文本内容..."
              className="w-full resize-y rounded-md border border-border bg-surface px-2.5 py-1.5 font-mono text-xs text-ink outline-none focus:border-amber/60"
            />
            <div className="flex justify-end">
              <Button
                variant="primary"
                size="sm"
                disabled={ingesting || !noteContent.trim()}
                onClick={() => void handleIngestText()}
              >
                {ingesting ? "入库中..." : "切分并入库"}
              </Button>
            </div>
          </div>
        )}

        {ingestBanner && (
          <div className="mt-2 rounded-md border border-sage/30 bg-sage/10 px-2.5 py-1.5 text-[11px] text-sage">
            {ingestBanner}
          </div>
        )}
      </section>

      {/* Hybrid Search */}
      <section className="rounded-xl border border-border bg-surface p-3">
        <h3 className="text-xs font-semibold text-ink">混合语义检索</h3>
        <div className="mt-2 flex items-center gap-1.5">
          <div className="relative flex-1">
            <SearchIcon className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-ink-dim" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void handleQuery();
              }}
              placeholder="检索知识库文档片段..."
              className="w-full rounded-lg border border-border bg-canvas py-1.5 pl-8 pr-2.5 text-xs text-ink outline-none focus:border-amber/60"
            />
          </div>
          <Button
            variant="outline"
            size="sm"
            disabled={searching || !searchQuery.trim()}
            onClick={() => void handleQuery()}
          >
            {searching ? "检索中" : "检索"}
          </Button>
        </div>

        <div className="mt-2.5 space-y-2">
          {searchResults.map((hit) => (
            <div
              key={hit.chunkId}
              className="rounded-lg border border-border bg-canvas/70 px-2.5 py-2"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="truncate font-mono text-[11px] font-medium text-ink">
                  {hit.title} #{hit.chunkIndex}
                </span>
                <span className="shrink-0 font-mono text-[10px] text-amber">
                  {(hit.similarity * 100).toFixed(1)}%
                </span>
              </div>
              <p className="mt-1 line-clamp-4 whitespace-pre-wrap text-xs leading-relaxed text-ink-muted">
                {hit.content}
              </p>
            </div>
          ))}
          {searchedOnce && searchResults.length === 0 && !searching && (
            <div className="py-3 text-center text-xs text-ink-dim">未检索到相关文档片段</div>
          )}
        </div>
      </section>

      {/* Indexed Documents */}
      <section className="rounded-xl border border-border bg-surface p-3">
        <h3 className="mb-2 text-xs font-semibold text-ink">
          已索引文档 ({documents.length})
        </h3>
        {loading ? (
          <div className="py-4 text-center font-mono text-xs text-ink-dim">加载中...</div>
        ) : documents.length === 0 ? (
          <div className="py-4 text-center text-xs text-ink-dim">
            知识库为空，可在上方选择目录或录入文本
          </div>
        ) : (
          <div className="space-y-1.5">
            {documents.map((doc) => (
              <div
                key={doc.id}
                className="flex items-center justify-between gap-2 rounded-lg border border-border bg-canvas/60 px-2.5 py-2"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <span className="truncate text-xs font-medium text-ink">{doc.title}</span>
                    <Badge variant="muted">{doc.chunkCount} 切片</Badge>
                  </div>
                  <p className="truncate font-mono text-[10px] text-ink-dim">{doc.source}</p>
                </div>
                <Button
                  variant="ghost"
                  size="icon"
                  onClick={() => void handleDelete(doc.id)}
                  title="从知识库移除"
                >
                  <TrashIcon className="h-3.5 w-3.5 text-ink-dim hover:text-crimson" />
                </Button>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
