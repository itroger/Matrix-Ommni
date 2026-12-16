import type { OmniClient } from "@matrix-agent/client-sdk";
import { RefreshIcon } from "@matrix-agent/markdown-renderer";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { errorMessage } from "../../../lib/query-client.ts";
import { queryKeys } from "../../../queries/keys.ts";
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
  const baseUrl = client.baseUrl;
  const queryClient = useQueryClient();
  const [pathInput, setPathInput] = useState("");
  const [ingestBanner, setIngestBanner] = useState<string | null>(null);
  const [showTextForm, setShowTextForm] = useState(false);
  const [noteTitle, setNoteTitle] = useState("");
  const [noteContent, setNoteContent] = useState("");
  const [searchQuery, setSearchQuery] = useState("");

  const documentsQuery = useQuery({
    queryKey: queryKeys.ragDocuments(baseUrl),
    queryFn: () => client.listRagDocuments(100),
  });
  const stats = documentsQuery.data?.stats ?? { documentCount: 0, chunkCount: 0 };
  const documents = documentsQuery.data?.documents ?? [];
  const loading = documentsQuery.isPending;

  const invalidateDocuments = () =>
    queryClient.invalidateQueries({ queryKey: queryKeys.ragDocuments(baseUrl) });

  const pickFolderMutation = useMutation({
    mutationFn: () => onPickFolder(),
    onSuccess: (res) => {
      if (!res.cancelled && res.path) {
        setPathInput(res.path);
      }
    },
  });

  const ingestPathMutation = useMutation({
    mutationFn: (path: string) => client.ingestRagPath({ path, recursive: true, maxFiles: 60 }),
    onMutate: () => {
      setIngestBanner(null);
    },
    onSuccess: (res) => {
      setIngestBanner(
        `入库完成：新增/更新 ${res.indexedCount} 篇，跳过 ${res.skippedCount} 篇，共 ${res.totalChunks} 个切片`,
      );
      return invalidateDocuments();
    },
  });

  const ingestTextMutation = useMutation({
    mutationFn: (input: { title: string; content: string }) =>
      client.ingestRagText({
        title: input.title || "快速笔记",
        content: input.content,
        docType: "markdown",
      }),
    onMutate: () => {
      setIngestBanner(null);
    },
    onSuccess: (res) => {
      setIngestBanner(
        res.skipped
          ? `内容未变化，已跳过（${res.chunkCount} 切片）`
          : `已入库「${res.document.title}」（${res.chunkCount} 切片）`,
      );
      setNoteTitle("");
      setNoteContent("");
      setShowTextForm(false);
      return invalidateDocuments();
    },
  });

  const searchMutation = useMutation({
    mutationFn: (query: string) => client.queryRag({ query, topK: 5 }),
  });
  const searchResults = searchMutation.data?.results ?? [];
  const searching = searchMutation.isPending;
  const searchedOnce = searchMutation.isSuccess;

  const deleteMutation = useMutation({
    mutationFn: (id: string) => client.deleteRagDocument(id),
    onSuccess: () => invalidateDocuments(),
  });

  const ingesting = ingestPathMutation.isPending || ingestTextMutation.isPending;
  const error =
    documentsQuery.error ??
    pickFolderMutation.error ??
    ingestPathMutation.error ??
    ingestTextMutation.error ??
    searchMutation.error ??
    deleteMutation.error;

  const handlePickAndSet = () => {
    pickFolderMutation.mutate();
  };

  const handleIngestPath = () => {
    const trimmed = pathInput.trim();
    if (!trimmed) return;
    ingestPathMutation.mutate(trimmed);
  };

  const handleIngestText = () => {
    if (!noteContent.trim()) return;
    ingestTextMutation.mutate({ title: noteTitle.trim(), content: noteContent });
  };

  const handleQuery = () => {
    const trimmed = searchQuery.trim();
    if (!trimmed) return;
    searchMutation.mutate(trimmed);
  };

  const handleDelete = (id: string) => {
    deleteMutation.mutate(id);
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto p-3.5">
      {error && (
        <div className="rounded-lg border border-crimson/30 bg-crimson/10 px-3 py-2 text-xs text-crimson">
          {errorMessage(error, "操作失败")}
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
            <Button variant="ghost" size="sm" onClick={() => setShowTextForm((v) => !v)}>
              {showTextForm ? "收起文本" : "+ 录入文本"}
            </Button>
            <Button
              variant="ghost"
              size="icon"
              onClick={() => void documentsQuery.refetch()}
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
              if (e.key === "Enter") handleIngestPath();
            }}
            placeholder="输入本地文件或目录绝对路径..."
            className="min-w-0 flex-1 rounded-lg border border-border bg-canvas px-2.5 py-1.5 font-mono text-xs text-ink outline-none focus:border-amber/60"
          />
          <Button
            variant="outline"
            size="icon"
            onClick={handlePickAndSet}
            title="在 Finder 中选择文件夹"
          >
            <FolderIcon className="h-3.5 w-3.5" />
          </Button>
          <Button
            variant="primary"
            size="sm"
            disabled={ingesting || !pathInput.trim()}
            onClick={handleIngestPath}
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
                onClick={handleIngestText}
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
                if (e.key === "Enter") handleQuery();
              }}
              placeholder="检索知识库文档片段..."
              className="w-full rounded-lg border border-border bg-canvas py-1.5 pl-8 pr-2.5 text-xs text-ink outline-none focus:border-amber/60"
            />
          </div>
          <Button
            variant="outline"
            size="sm"
            disabled={searching || !searchQuery.trim()}
            onClick={handleQuery}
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
        <h3 className="mb-2 text-xs font-semibold text-ink">已索引文档 ({documents.length})</h3>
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
                  onClick={() => handleDelete(doc.id)}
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
