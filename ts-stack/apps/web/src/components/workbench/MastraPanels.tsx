"use client";

import type {
  AgentNetworkRunResult,
  AgentNetworkStreamEvent,
  EvalSummary,
  LogStreamSummary,
  LogsCatalog,
  LogTailResponse,
  MCPToolSummary,
  MemorySearchHit,
  OmniClient,
  OpenCodeMCPServer,
  RagDocumentSummary,
  RagSearchHit,
  RagStats,
  SpecialistAgentInfo,
  TelemetrySpanRecord,
  TelemetrySummary,
  WorkflowRunResult,
  WorkflowStreamEventEnvelope,
  WorkflowSummary,
  HealthStatus,
  TranscriptEntry,
} from "@matrix-agent/client-sdk";
import type { InteractionMode } from "@matrix-agent/shared-types";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { cn } from "../../lib/cn.ts";
import { useOmniWorkbenchStore } from "../../state/omni-workbench-store.ts";
import { FolderIcon, RefreshIcon, SearchIcon, TerminalIcon, TrashIcon } from "../icons.tsx";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";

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
                  <Badge variant="muted">{hit.kind}</Badge>
                  <span className="font-mono text-[10px] text-ink-dim">{hit.sourceMode}</span>
                </div>
                {typeof hit.similarity === "number" && (
                  <span className="font-mono text-[10px] text-amber">
                    {(hit.similarity * 100).toFixed(1)}%
                  </span>
                )}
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

// =============================================================================
// 2. Workflows Panel (Mastra vNext Workflows + Suspend/Resume Approval)
// =============================================================================

export function WorkflowsPanel({
  client,
  workspacePath,
  modelTier,
}: {
  client: OmniClient;
  workspacePath: string;
  modelTier: string;
}) {
  const [workflows, setWorkflows] = useState<WorkflowSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [runningId, setRunningId] = useState<string | null>(null);
  const [resuming, setResuming] = useState(false);
  const [lastRun, setLastRun] = useState<WorkflowRunResult | null>(null);
  const [streamEvents, setStreamEvents] = useState<WorkflowStreamEventEnvelope[]>([]);
  const [customTitle, setCustomTitle] = useState("");
  const [error, setError] = useState<string | null>(null);

  const loadWorkflows = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const list = await client.listWorkflows();
      setWorkflows(list);
    } catch (err) {
      setError(err instanceof Error ? err.message : "加载工作流失败");
    } finally {
      setLoading(false);
    }
  }, [client]);

  useEffect(() => {
    void loadWorkflows();
  }, [loadWorkflows]);

  const handleRun = async (wf: WorkflowSummary) => {
    setRunningId(wf.id);
    setError(null);
    setStreamEvents([]);
    try {
      const input: Record<string, unknown> = {
        modelTier,
      };
      if ((wf.id === "workspace-audit" || wf.id === "daily-briefing") && workspacePath) {
        input.workspacePath = workspacePath;
      }
      const res = await client.streamWorkflow(wf.id, input, (evt) => {
        setStreamEvents((prev) => [...prev.slice(-49), evt]);
      });
      setLastRun(res);
      if (res.suspendPayload?.suggestedTitle) {
        setCustomTitle(String(res.suspendPayload.suggestedTitle));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "执行工作流失败");
    } finally {
      setRunningId(null);
    }
  };

  const handleResume = async (approved: boolean) => {
    if (!lastRun) return;
    setResuming(true);
    setError(null);
    try {
      const stepId = lastRun.suspendedSteps?.[0]?.[0] ?? "save-to-notes";
      const res = await client.resumeWorkflowStream(
        lastRun.workflowId,
        lastRun.runId,
        stepId,
        {
          approved,
          customTitle: customTitle.trim() || undefined,
        },
        (evt) => {
          setStreamEvents((prev) => [...prev.slice(-49), evt]);
        },
      );
      setLastRun(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : "恢复工作流失败");
    } finally {
      setResuming(false);
    }
  };

  const stepStatusList = useMemo(() => {
    const map = new Map<string, string>();
    for (const evt of streamEvents) {
      if (!evt.stepId) continue;
      if (evt.status) {
        map.set(evt.stepId, evt.status);
      } else if (evt.type === "workflow-step-start") {
        map.set(evt.stepId, "running");
      } else if (evt.type === "workflow-step-finish" && map.get(evt.stepId) === "running") {
        map.set(evt.stepId, "success");
      }
    }
    return Array.from(map.entries());
  }, [streamEvents]);

  const previewMarkdown =
    lastRun?.suspendPayload?.briefingPreview ??
    (typeof lastRun?.result?.briefingMarkdown === "string"
      ? lastRun.result.briefingMarkdown
      : null) ??
    (typeof lastRun?.result?.reportMarkdown === "string"
      ? lastRun.result.reportMarkdown
      : null);

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto p-3.5">
      {error && (
        <div className="rounded-lg border border-crimson/30 bg-crimson/10 px-3 py-2 text-xs text-crimson">
          {error}
        </div>
      )}

      <div className="space-y-2.5">
        {loading ? (
          <div className="py-6 text-center font-mono text-xs text-ink-dim">
            加载 Mastra 工作流...
          </div>
        ) : (
          workflows.map((wf) => {
            const isRunning = runningId === wf.id;
            return (
              <div
                key={wf.id}
                className="rounded-xl border border-border bg-surface p-3"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      <span className="text-xs font-semibold text-ink">{wf.name}</span>
                      {wf.supportsSuspendResume && (
                        <Badge variant="warning">审批挂起</Badge>
                      )}
                    </div>
                    <p className="mt-1 text-[11px] leading-relaxed text-ink-dim">
                      {wf.description}
                    </p>
                    {wf.controlFlow && wf.controlFlow.length > 0 && (
                      <div className="mt-1.5 flex flex-wrap gap-1">
                        {wf.controlFlow.map((cf) => (
                          <Badge key={cf} variant="muted">
                            {cf}
                          </Badge>
                        ))}
                      </div>
                    )}
                  </div>
                  <Button
                    variant="primary"
                    size="sm"
                    className="shrink-0 whitespace-nowrap"
                    disabled={runningId !== null || resuming}
                    onClick={() => void handleRun(wf)}
                  >
                    {isRunning ? "运行中..." : "运行"}
                  </Button>
                </div>
              </div>
            );
          })
        )}
      </div>

      {/* Live Streaming Step Timeline */}
      {stepStatusList.length > 0 && (
        <section className="rounded-xl border border-border bg-surface p-3">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-semibold text-ink">实时步骤状态流</span>
            <span className="font-mono text-[10px] text-ink-dim">
              {streamEvents.length} events
            </span>
          </div>
          <div className="mt-2 flex flex-wrap gap-1.5">
            {stepStatusList.map(([stepId, status]) => (
              <Badge
                key={stepId}
                variant={
                  status === "success"
                    ? "success"
                    : status === "suspended"
                      ? "warning"
                      : status === "failed"
                        ? "danger"
                        : "muted"
                }
              >
                {stepId}: {status}
              </Badge>
            ))}
          </div>
        </section>
      )}

      {/* Live Run Output & Suspend/Resume Approval Card */}
      {lastRun && (
        <section
          className={cn(
            "rounded-xl border p-3",
            lastRun.status === "suspended"
              ? "border-amber/50 bg-amber/5"
              : lastRun.status === "failed"
                ? "border-crimson/40 bg-crimson/5"
                : "border-border bg-surface",
          )}
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="font-mono text-xs font-semibold text-ink">
                {lastRun.workflowId}
              </span>
              <Badge
                variant={
                  lastRun.status === "suspended"
                    ? "warning"
                    : lastRun.status === "failed"
                      ? "danger"
                      : "success"
                }
              >
                {lastRun.status === "suspended"
                  ? "等待人工确认"
                  : lastRun.status === "failed"
                    ? "执行失败"
                    : "已完成"}
              </Badge>
            </div>
            <span className="font-mono text-[10px] text-ink-dim">
              {lastRun.runId.slice(0, 8)}
            </span>
          </div>

          {lastRun.status === "suspended" && (
            <div className="mt-2.5 space-y-2 rounded-lg border border-amber/30 bg-canvas/80 p-2.5">
              <p className="text-xs text-ink">
                {lastRun.suspendPayload?.message ?? "工作流已挂起，请确认是否继续执行下一步。"}
              </p>
              <input
                type="text"
                value={customTitle}
                onChange={(e) => setCustomTitle(e.target.value)}
                placeholder="Apple Notes 标题"
                className="w-full rounded-md border border-border bg-surface px-2.5 py-1.5 text-xs text-ink outline-none focus:border-amber/60"
              />
              <div className="flex items-center gap-2">
                <Button
                  variant="primary"
                  size="sm"
                  disabled={resuming}
                  onClick={() => void handleResume(true)}
                >
                  {resuming ? "恢复中..." : "确认写入 Apple Notes"}
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={resuming}
                  onClick={() => void handleResume(false)}
                >
                  仅保留预览
                </Button>
              </div>
            </div>
          )}

          {lastRun.status === "success" && lastRun.result && (
            <div className="mt-2 flex flex-wrap gap-1.5 text-[11px] text-ink-dim">
              {typeof lastRun.result.savedToNotes === "boolean" && (
                <Badge variant={lastRun.result.savedToNotes ? "success" : "muted"}>
                  Apple Notes: {lastRun.result.savedToNotes ? "已写入" : "未写入"}
                </Badge>
              )}
              {typeof lastRun.result.savedToMemory === "boolean" && (
                <Badge variant={lastRun.result.savedToMemory ? "success" : "muted"}>
                  长期记忆: {lastRun.result.savedToMemory ? "已归档" : "未归档"}
                </Badge>
              )}
            </div>
          )}

          {lastRun.error && (
            <p className="mt-2 text-xs text-crimson">{lastRun.error}</p>
          )}

          {previewMarkdown && (
            <pre className="mt-2.5 max-h-[340px] overflow-y-auto whitespace-pre-wrap rounded-lg border border-border bg-canvas p-2.5 font-sans text-xs leading-relaxed text-ink">
              {previewMarkdown}
            </pre>
          )}
        </section>
      )}
    </div>
  );
}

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

// =============================================================================
// 4. Agent Network Panel (Mastra Multi-Agent Collaboration)
// =============================================================================

export function NetworkPanel({
  client,
  modelTier,
}: {
  client: OmniClient;
  modelTier: string;
}) {
  const [agents, setAgents] = useState<SpecialistAgentInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [task, setTask] = useState("");
  const [running, setRunning] = useState(false);
  const [streamingText, setStreamingText] = useState("");
  const [liveDelegations, setLiveDelegations] = useState<
    Array<{
      id: string;
      agent: string;
      status: "running" | "done";
      preview: string;
    }>
  >([]);
  const [result, setResult] = useState<AgentNetworkRunResult | null>(null);
  const [showTrace, setShowTrace] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const loadAgents = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await client.listNetworkAgents();
      setAgents(data.agents);
    } catch (err) {
      setError(err instanceof Error ? err.message : "加载专家 Agent 列表失败");
    } finally {
      setLoading(false);
    }
  }, [client]);

  useEffect(() => {
    void loadAgents();
    return () => {
      abortRef.current?.abort();
    };
  }, [loadAgents]);

  const handleStop = () => {
    abortRef.current?.abort();
    abortRef.current = null;
  };

  const handleRun = async () => {
    const trimmed = task.trim();
    if (!trimmed) return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setRunning(true);
    setError(null);
    setResult(null);
    setStreamingText("");
    setLiveDelegations([]);

    try {
      const res = await client.streamNetworkTask(
        { task: trimmed, modelTier },
        (event: AgentNetworkStreamEvent) => {
          if (event.type === "text-delta" && event.delta) {
            setStreamingText((prev) => prev + event.delta);
          } else if (event.type === "agent-delegation-start" && event.agent) {
            const id = event.toolCallId ?? `${event.agent}-${event.timestamp}`;
            setLiveDelegations((prev) => [
              ...prev,
              {
                id,
                agent: event.agent!,
                status: "running",
                preview: "",
              },
            ]);
          } else if (event.type === "agent-delegation-delta" && event.delta) {
            setLiveDelegations((prev) =>
              prev.map((item) =>
                (event.toolCallId && item.id === event.toolCallId) ||
                (!event.toolCallId && item.agent === event.agent && item.status === "running")
                  ? { ...item, preview: item.preview + event.delta }
                  : item,
              ),
            );
          } else if (event.type === "agent-delegation-finish" && event.agent) {
            setLiveDelegations((prev) =>
              prev.map((item) =>
                (event.toolCallId && item.id === event.toolCallId) ||
                (!event.toolCallId && item.agent === event.agent && item.status === "running")
                  ? {
                      ...item,
                      status: "done",
                      preview: event.output ?? item.preview,
                    }
                  : item,
              ),
            );
          } else if (event.type === "network-result" && event.result) {
            setResult(event.result);
          }
        },
        controller.signal,
      );
      setResult(res);
    } catch (err) {
      if (!controller.signal.aborted) {
        setError(err instanceof Error ? err.message : "多智能体协作执行失败");
      }
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
      }
      setRunning(false);
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto p-3.5">
      {error && (
        <div className="rounded-lg border border-crimson/30 bg-crimson/10 px-3 py-2 text-xs text-crimson">
          {error}
        </div>
      )}

      {/* Specialist Roster */}
      <section className="rounded-xl border border-border bg-surface p-3">
        <div className="mb-2 flex items-center justify-between">
          <div>
            <h3 className="text-xs font-semibold text-ink">Mastra Agent Network</h3>
            <p className="mt-0.5 text-[11px] text-ink-dim">
              路由协调器按任务目标自动委派以下专家协同完成
            </p>
          </div>
          <Badge variant="chat">{agents.length} 专家</Badge>
        </div>

        {loading ? (
          <div className="py-3 text-center font-mono text-xs text-ink-dim">加载中...</div>
        ) : (
          <div className="space-y-1.5">
            {agents.map((ag) => (
              <div
                key={ag.id}
                className="rounded-lg border border-border bg-canvas/70 px-2.5 py-2"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono text-xs font-medium text-ink">{ag.name}</span>
                  <span className="text-[11px] text-ink-dim">{ag.role}</span>
                </div>
                <p className="mt-1 text-[11px] text-ink-muted">
                  {ag.capabilities.join(" · ")}
                </p>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Collaborative Task Runner */}
      <section className="rounded-xl border border-border bg-surface p-3">
        <h3 className="text-xs font-semibold text-ink">发起多智能体协作任务</h3>
        <textarea
          value={task}
          onChange={(e) => setTask(e.target.value)}
          rows={3}
          placeholder="例如：结合知识库文档与当前工作区 Git 状态，总结最近改动与下一步优先级建议"
          className="mt-2 w-full resize-y rounded-lg border border-border bg-canvas px-2.5 py-2 text-xs leading-relaxed text-ink outline-none focus:border-amber/60"
        />
        <div className="mt-2 flex items-center justify-between gap-2">
          <span className="font-mono text-[10px] text-ink-dim">
            实时 SSE 流式推送委派过程 · 自动记录 OTel Trace 与 Evals 评分
          </span>
          <div className="flex items-center gap-1.5">
            {running && (
              <Button variant="secondary" size="sm" onClick={handleStop}>
                停止
              </Button>
            )}
            <Button
              variant="primary"
              size="sm"
              disabled={running || !task.trim()}
              onClick={() => void handleRun()}
            >
              {running ? "流式协作中..." : "启动协作"}
            </Button>
          </div>
        </div>
      </section>

      {/* Live Streaming Progress */}
      {running && !result && (
        <section className="rounded-xl border border-amber/30 bg-surface p-3">
          <div className="flex items-center justify-between gap-2">
            <Badge variant="chat">流式推送中</Badge>
            <span className="font-mono text-[10px] text-ink-dim">
              {liveDelegations.length > 0
                ? `已委派 ${liveDelegations.length} 次专家调用`
                : "正在规划专家路由..."}
            </span>
          </div>

          {liveDelegations.length > 0 && (
            <div className="mt-2 space-y-1.5">
              {liveDelegations.map((d) => (
                <div
                  key={d.id}
                  className="rounded-lg border border-border bg-canvas/70 px-2.5 py-1.5 text-[11px]"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono font-medium text-ink">{d.agent}</span>
                    <Badge variant={d.status === "done" ? "success" : "muted"}>
                      {d.status === "done" ? "已完成" : "执行中"}
                    </Badge>
                  </div>
                  {d.preview && (
                    <p className="mt-1 line-clamp-2 font-mono text-[10px] text-ink-muted">
                      {d.preview}
                    </p>
                  )}
                </div>
              ))}
            </div>
          )}

          {streamingText && (
            <pre className="mt-2.5 max-h-[340px] overflow-y-auto whitespace-pre-wrap rounded-lg border border-border bg-canvas p-2.5 font-sans text-xs leading-relaxed text-ink">
              {streamingText}
            </pre>
          )}
        </section>
      )}

      {/* Run Result */}
      {result && (
        <section className="rounded-xl border border-border bg-surface p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              <Badge variant="success">
                总评 {(result.evaluation.scores.overall * 100).toFixed(0)}分
              </Badge>
              <span className="font-mono text-[10px] text-ink-dim">
                {(result.durationMs / 1000).toFixed(1)}s · trace {result.traceId.slice(0, 8)}
              </span>
            </div>
            <button
              type="button"
              onClick={() => setShowTrace((v) => !v)}
              className="text-[11px] text-amber hover:underline cursor-pointer"
            >
              {showTrace ? "收起委派轨迹" : `委派轨迹 (${result.delegatedAgents.length})`}
            </button>
          </div>

          {result.delegatedAgents.length > 0 && (
            <div className="mt-2 flex flex-wrap gap-1">
              {result.delegatedAgents.map((name) => (
                <Badge key={name} variant="muted">
                  {name}
                </Badge>
              ))}
            </div>
          )}

          {showTrace && result.interactionSummary && (
            <pre className="mt-2 max-h-48 overflow-y-auto whitespace-pre-wrap rounded-lg border border-border bg-canvas/80 p-2 font-mono text-[11px] leading-relaxed text-ink-muted">
              {result.interactionSummary}
            </pre>
          )}

          <pre className="mt-2.5 max-h-[340px] overflow-y-auto whitespace-pre-wrap rounded-lg border border-border bg-canvas p-2.5 font-sans text-xs leading-relaxed text-ink">
            {result.finalAnswer}
          </pre>
        </section>
      )}
    </div>
  );
}

// =============================================================================
// 5. Observability Panel (Mastra Evals + OTel Telemetry Traces)
// =============================================================================

export function ObservabilityPanel({ client }: { client: OmniClient }) {
  const [evals, setEvals] = useState<EvalSummary | null>(null);
  const [telemetry, setTelemetry] = useState<{
    summary: TelemetrySummary;
    spans: TelemetrySpanRecord[];
  } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [evalData, traceData] = await Promise.all([
        client.getEvalsSummary(20),
        client.getTelemetryTraces(30),
      ]);
      setEvals(evalData);
      setTelemetry(traceData);
    } catch (err) {
      setError(err instanceof Error ? err.message : "加载观测数据失败");
    } finally {
      setLoading(false);
    }
  }, [client]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const fmtPct = (v: number) => `${Math.round(v * 100)}%`;

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto p-3.5">
      {error && (
        <div className="rounded-lg border border-crimson/30 bg-crimson/10 px-3 py-2 text-xs text-crimson">
          {error}
        </div>
      )}

      {/* Evals Summary */}
      <section className="rounded-xl border border-border bg-surface p-3">
        <div className="mb-2.5 flex items-center justify-between gap-2">
          <div>
            <h3 className="text-xs font-semibold text-ink">Mastra Evals 质量评估</h3>
            <p className="mt-0.5 font-mono text-[11px] text-ink-dim">
              累计评估 {evals?.totalRuns ?? 0} 次（Chat & Network 自动打分）
            </p>
          </div>
          <Button
            variant="ghost"
            size="icon"
            onClick={() => void loadAll()}
            title="刷新观测指标"
          >
            <RefreshIcon className="h-3.5 w-3.5" />
          </Button>
        </div>

        {loading && !evals ? (
          <div className="py-4 text-center font-mono text-xs text-ink-dim">加载中...</div>
        ) : (
          <>
            <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
              {[
                { label: "综合", value: fmtPct(evals?.averages.overall ?? 0) },
                { label: "相关性", value: fmtPct(evals?.averages.relevancy ?? 0) },
                { label: "完整性", value: fmtPct(evals?.averages.completeness ?? 0) },
                { label: "安全性", value: fmtPct(evals?.averages.safety ?? 0) },
                ...(evals?.averages.toneConsistency !== undefined
                  ? [{ label: "语气一致", value: fmtPct(evals.averages.toneConsistency) }]
                  : []),
                ...(evals?.averages.hallucination !== undefined
                  ? [{ label: "幻觉率↓", value: fmtPct(evals.averages.hallucination) }]
                  : []),
                ...(evals?.averages.bias !== undefined
                  ? [{ label: "偏见率↓", value: fmtPct(evals.averages.bias) }]
                  : []),
                ...(evals?.averages.toxicity !== undefined
                  ? [{ label: "毒性↓", value: fmtPct(evals.averages.toxicity) }]
                  : []),
                ...(evals?.averages.faithfulness !== undefined
                  ? [{ label: "忠实度", value: fmtPct(evals.averages.faithfulness) }]
                  : []),
                ...(evals?.averages.summarization !== undefined
                  ? [{ label: "摘要质量", value: fmtPct(evals.averages.summarization) }]
                  : []),
              ].map((m) => (
                <div
                  key={m.label}
                  className="rounded-lg border border-border bg-canvas/70 px-2 py-2 text-center"
                >
                  <div className="font-mono text-sm font-semibold text-ink">{m.value}</div>
                  <div className="mt-0.5 text-[10px] text-ink-dim">{m.label}</div>
                </div>
              ))}
            </div>

            {evals && evals.recent.length > 0 && (
              <div className="mt-2.5 space-y-1.5">
                {evals.recent.slice(0, 6).map((item) => (
                  <div
                    key={item.id}
                    className="rounded-lg border border-border bg-canvas/60 px-2.5 py-2"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5">
                        <Badge variant={item.source === "network" ? "chat" : "muted"}>
                          {item.source}
                        </Badge>
                        <span className="font-mono text-[10px] text-sage">
                          综合 {fmtPct(item.scores.overall)}
                        </span>
                      </div>
                      <span className="font-mono text-[10px] text-ink-dim">
                        相关 {fmtPct(item.scores.relevancy)} · 完整 {fmtPct(item.scores.completeness)}
                      </span>
                    </div>
                    <p className="mt-1 truncate text-xs text-ink-muted">{item.inputPreview}</p>
                  </div>
                ))}
              </div>
            )}
          </>
        )}
      </section>

      {/* OTel Telemetry Spans */}
      <section className="rounded-xl border border-border bg-surface p-3">
        <div className="mb-2 flex items-center justify-between gap-2">
          <div>
            <h3 className="text-xs font-semibold text-ink">OpenTelemetry 链路追踪</h3>
            <p className="mt-0.5 font-mono text-[11px] text-ink-dim">
              {telemetry?.summary.totalSpans ?? 0} Spans · 均耗{" "}
              {telemetry?.summary.avgDurationMs ?? 0}ms · 错误{" "}
              {telemetry?.summary.errorCount ?? 0}
            </p>
          </div>
          <Badge variant={telemetry?.summary.otelEnabled ? "success" : "muted"}>
            {telemetry?.summary.otlpEndpoint ? "OTLP" : "Local OTel"}
          </Badge>
        </div>

        {telemetry && telemetry.spans.length > 0 ? (
          <div className="space-y-1.5">
            {telemetry.spans.slice(0, 12).map((span) => (
              <div
                key={`${span.traceId}-${span.spanId}`}
                className="flex items-center justify-between gap-2 rounded-lg border border-border bg-canvas/60 px-2.5 py-1.5"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <span
                      className={cn(
                        "h-1.5 w-1.5 shrink-0 rounded-full",
                        span.status === "ok" ? "bg-sage" : "bg-crimson",
                      )}
                    />
                    <span className="truncate font-mono text-[11px] font-medium text-ink">
                      {span.name}
                    </span>
                  </div>
                  <p className="truncate font-mono text-[10px] text-ink-dim">
                    trace {span.traceId.slice(0, 12)}
                  </p>
                </div>
                <span className="shrink-0 font-mono text-[11px] text-amber">
                  {span.durationMs}ms
                </span>
              </div>
            ))}
          </div>
        ) : (
          <div className="py-4 text-center text-xs text-ink-dim">
            暂无链路记录，发起对话或协作后自动采集
          </div>
        )}
      </section>
    </div>
  );
}

// =============================================================================
// 6. Logs Panel (agent-server console output, tailed from ~/Library/Logs)
// =============================================================================

const LOG_STREAM_LABELS: Record<LogStreamSummary["id"], string> = {
  combined: "全部 (脚本启动)",
  stdout: "stdout",
  stderr: "stderr",
};

const LOG_LINE_OPTIONS = [200, 500, 1000, 2000] as const;
const LOG_AUTO_REFRESH_MS = 3000;

export function LogsPanel({ client }: { client: OmniClient }) {
  const [catalog, setCatalog] = useState<LogsCatalog | null>(null);
  const [activeStream, setActiveStream] = useState<LogStreamSummary["id"] | null>(null);
  const [lineCount, setLineCount] = useState<number>(500);
  const [tail, setTail] = useState<LogTailResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [autoRefresh, setAutoRefresh] = useState(true);
  const preRef = useRef<HTMLPreElement | null>(null);
  const tailSeqRef = useRef(0);
  const activeStreamRef = useRef<LogStreamSummary["id"] | null>(null);
  activeStreamRef.current = activeStream;
  const lineCountRef = useRef<number>(lineCount);
  lineCountRef.current = lineCount;

  const loadTail = useCallback(
    async (stream: LogStreamSummary["id"], lines: number) => {
      const seq = ++tailSeqRef.current;
      const nextTail = await client.getLogTail(stream, lines);
      if (seq === tailSeqRef.current) {
        setTail(nextTail);
      }
    },
    [client],
  );

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const nextCatalog = await client.getLogsCatalog();
      setCatalog(nextCatalog);
      const currentStream = activeStreamRef.current;
      const nextStream =
        currentStream && nextCatalog.streams.some((s) => s.id === currentStream)
          ? currentStream
          : (nextCatalog.streams[0]?.id ?? null);
      if (nextStream !== currentStream) {
        setActiveStream(nextStream);
      }
      if (nextStream) {
        await loadTail(nextStream, lineCountRef.current);
      } else {
        setTail(null);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "加载 agent-server 日志失败");
    } finally {
      setLoading(false);
    }
  }, [client, loadTail]);

  // Initial catalog + tail load on mount (never re-runs when activeStream updates).
  useEffect(() => {
    void refresh();
  }, [refresh]);

  // Refetch tail when the user switches streams or changes lineCount.
  const prevStreamLineRef = useRef<{ stream: LogStreamSummary["id"] | null; lines: number }>({
    stream: null,
    lines: lineCount,
  });
  useEffect(() => {
    const prev = prevStreamLineRef.current;
    prevStreamLineRef.current = { stream: activeStream, lines: lineCount };
    // Skip the initial null -> firstStream transition handled by refresh().
    if (!activeStream || prev.stream === null) return;
    if (prev.stream === activeStream && prev.lines === lineCount) return;
    void loadTail(activeStream, lineCount).catch((err) => {
      setError(err instanceof Error ? err.message : "加载 agent-server 日志失败");
    });
  }, [activeStream, lineCount, loadTail]);

  // Background tail polling (keeps the console live without refetching the
  // catalog every tick).
  useEffect(() => {
    if (!autoRefresh || !activeStream) return;
    const timer = setInterval(() => {
      void loadTail(activeStream, lineCount).catch(() => {});
    }, LOG_AUTO_REFRESH_MS);
    return () => clearInterval(timer);
  }, [autoRefresh, activeStream, lineCount, loadTail]);

  // Follow mode: keep the viewport pinned to the newest lines.
  useEffect(() => {
    const el = preRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [tail?.content]);

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2.5 p-3.5">
      {error && (
        <div className="rounded-lg border border-crimson/30 bg-crimson/10 px-3 py-2 text-xs text-crimson">
          {error}
        </div>
      )}

      <section className="flex min-h-0 flex-1 flex-col rounded-xl border border-border bg-surface p-3">
        <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <h3 className="text-xs font-semibold text-ink">agent-server 控制台日志</h3>
            <p className="mt-0.5 truncate font-mono text-[11px] text-ink-dim">
              {catalog?.dir ?? "…"}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <label className="flex cursor-pointer items-center gap-1 text-xs text-ink-muted">
              <input
                type="checkbox"
                checked={autoRefresh}
                onChange={(e) => setAutoRefresh(e.target.checked)}
                className="h-3 w-3 accent-[var(--color-terracotta,#C86242)]"
              />
              自动刷新
            </label>
            <select
              value={lineCount}
              onChange={(e) => setLineCount(Number(e.target.value))}
              className="rounded-md border border-border bg-canvas px-1.5 py-1 font-mono text-[11px] text-ink"
            >
              {LOG_LINE_OPTIONS.map((n) => (
                <option key={n} value={n}>
                  {n} 行
                </option>
              ))}
            </select>
            <Button
              variant="ghost"
              size="icon"
              onClick={() => void refresh()}
              title="重新加载日志"
            >
              <RefreshIcon className="h-3.5 w-3.5" />
            </Button>
          </div>
        </div>

        {/* Stream switcher: combined (manual start) vs stdout/stderr (launchd) */}
        <div className="mb-2 flex flex-wrap items-center gap-1.5">
          {(catalog?.streams ?? []).map((stream) => (
            <button
              key={stream.id}
              type="button"
              onClick={() => setActiveStream(stream.id)}
              className={cn(
                "rounded-md border px-2 py-0.5 font-mono text-[11px] transition-colors cursor-pointer",
                activeStream === stream.id
                  ? "border-amber/40 bg-canvas text-ink"
                  : "border-transparent text-ink-dim hover:bg-surface-hover hover:text-ink-muted",
              )}
            >
              {LOG_STREAM_LABELS[stream.id]}
            </button>
          ))}
          {catalog && catalog.streams.length > 0 && tail && (
            <span className="ml-auto font-mono text-[10px] text-ink-dim">
              {tail.lines} 行 · {(tail.sizeBytes / 1024).toFixed(1)} KB
              {tail.truncated ? " · 已截取尾部" : ""}
            </span>
          )}
        </div>

        {loading && !tail ? (
          <div className="py-4 text-center font-mono text-xs text-ink-dim">加载中...</div>
        ) : catalog && catalog.streams.length === 0 ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
            <p className="text-xs font-medium text-ink-muted">未发现日志文件</p>
            <p className="max-w-xs text-xs text-ink-dim">
              通过 infra/scripts/start-all.sh 启动时日志写入
              agent-server.log；launchd 常驻模式则拆分为 stdout / stderr 两个文件。
            </p>
          </div>
        ) : (
          <pre
            ref={preRef}
            className="min-h-0 flex-1 overflow-auto rounded-lg border border-border bg-canvas px-2.5 py-2 font-mono text-[11px] leading-[1.55] whitespace-pre-wrap break-all text-ink-muted"
          >
            {tail?.content?.trim()
              ? tail.content
              : "（当前窗口内暂无日志输出）"}
          </pre>
        )}
      </section>
    </div>
  );
}

// =============================================================================
// 7. MCP Panel (Matrix Chat tool registry + OpenCode MCP servers)
// =============================================================================

export function McpPanel({
  client,
  mode,
  mcpTools,
  workspacePath,
  health,
}: {
  client: OmniClient;
  mode: InteractionMode;
  mcpTools: MCPToolSummary[];
  workspacePath: string;
  health: HealthStatus | null;
}) {
  const [servers, setServers] = useState<OpenCodeMCPServer[] | null>(null);

  // Tool-call usage for the active transcript. Subscribe to a compact string
  // key of tool names/statuses so per-token text/reasoning SSE deltas never
  // re-render McpPanel or re-run aggregateToolUsage.
  const toolUsageKey = useOmniWorkbenchStore((s) => {
    let key = "";
    for (const entry of s.transcript) {
      for (const tool of entry.tools) {
        key += `${tool.toolName}:${tool.status};`;
      }
    }
    return key;
  });
  const toolUsage = useMemo(
    () => aggregateToolUsage(useOmniWorkbenchStore.getState().transcript),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [toolUsageKey],
  );

  const loadServers = useCallback(async () => {
    setServers(null);
    try {
      setServers(await client.listOpenCodeMCP(workspacePath || undefined));
    } catch {
      setServers([]);
    }
  }, [client, workspacePath]);

  useEffect(() => {
    void loadServers();
  }, [loadServers]);

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-3.5">
      {/* Service health: tool gateway + image generation + OpenCode V2
          (macOS `InspectorMcpTab` "MCP 工具服务" parity) */}
      <section className="rounded-xl border border-border bg-surface p-3">
        <div className="mb-2">
          <h3 className="text-xs font-semibold text-ink">MCP 工具服务</h3>
          <p className="mt-0.5 text-[11px] text-ink-dim">工具网关与配套服务健康状态</p>
        </div>
        <div className="flex flex-col gap-2">
          <StatusRow
            title="MCP 工具总数"
            value={String(health?.services.mcpToolsCount ?? 0)}
          />
          {health?.services.imageGen && (
            <StatusRow
              title="图像生成"
              value={health.services.imageGen.ok ? health.services.imageGen.model : "standby"}
              ok={health.services.imageGen.ok}
              error={health.services.imageGen.error}
            />
          )}
          {health?.services.opencodeV2 && (
            <StatusRow
              title="OpenCode V2"
              value={health.services.opencodeV2.version ?? (health.services.opencodeV2.ok ? "online" : "offline")}
              ok={health.services.opencodeV2.ok}
              error={health.services.opencodeV2.error}
            />
          )}
        </div>
      </section>

      {/* Chat engine: Matrix Chat MCP tool registry */}
      <section className="rounded-xl border border-border bg-surface p-3">
        <div className="mb-2 flex items-center justify-between gap-2">
          <div>
            <h3 className="text-xs font-semibold text-ink">
              Matrix Chat MCP 工具（{mcpTools.length}）
            </h3>
            <p className="mt-0.5 text-[11px] text-ink-dim">
              聊天模式加载的 MCP 工具注册表
            </p>
          </div>
          <Badge variant={mode === "chat" ? "chat" : "muted"}>
            {mode === "chat" ? "当前引擎" : "Chat"}
          </Badge>
        </div>

        {mcpTools.length === 0 ? (
          <div className="flex flex-col items-center gap-2 py-4 text-center">
            <TerminalIcon className="h-5 w-5 text-ink-dim" />
            <p className="text-xs font-medium text-ink-muted">暂无 MCP 工具注册</p>
          </div>
        ) : (
          <div className="flex flex-col gap-2">
            {mcpTools.map((tool) => (
              <div
                key={tool.name}
                className="rounded-lg border border-border bg-canvas/60 p-2.5"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate font-mono text-xs font-semibold text-ink">
                    {tool.name}
                  </span>
                  <Badge
                    variant={
                      tool.riskLevel === "high" || tool.riskLevel === "critical"
                        ? "danger"
                        : tool.riskLevel === "medium"
                          ? "warning"
                          : "success"
                    }
                  >
                    {tool.riskLevel}
                  </Badge>
                </div>
                <p className="mt-1 text-xs leading-relaxed text-ink-dim">
                  {tool.description}
                </p>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Code engine: OpenCode MCP servers */}
      <section className="rounded-xl border border-border bg-surface p-3">
        <div className="mb-2 flex items-center justify-between gap-2">
          <div>
            <h3 className="text-xs font-semibold text-ink">OpenCode MCP 服务器</h3>
            <p className="mt-0.5 text-[11px] text-ink-dim">
              代码模式读取 OpenCode 的 MCP 配置，而非 Matrix Chat 注册表
            </p>
          </div>
          <div className="flex items-center gap-1.5">
            <Badge variant={mode === "code" ? "code" : "muted"}>
              {mode === "code" ? "当前引擎" : "Code"}
            </Badge>
            <Button
              variant="ghost"
              size="icon"
              onClick={() => void loadServers()}
              title="重新加载"
            >
              <RefreshIcon className="h-3.5 w-3.5" />
            </Button>
          </div>
        </div>

        {servers === null ? (
          <div className="py-4 text-center font-mono text-xs text-ink-dim">
            加载 OpenCode MCP 服务器中...
          </div>
        ) : servers.length === 0 ? (
          <div className="flex flex-col items-center gap-2 py-4 text-center">
            <TerminalIcon className="h-5 w-5 text-ink-dim" />
            <p className="text-xs font-medium text-ink-muted">暂无 OpenCode MCP 服务器</p>
          </div>
        ) : (
          <div className="flex flex-col gap-2">
            {servers.map((server) => (
              <div
                key={server.name}
                className="rounded-lg border border-border bg-canvas/60 p-2.5"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate font-mono text-xs font-semibold text-ink">
                    {server.title || server.name}
                  </span>
                  <Badge
                    variant={
                      server.status === "connected"
                        ? "success"
                        : server.status === "failed" || server.status === "needs_auth"
                          ? "danger"
                          : "warning"
                    }
                  >
                    {server.status}
                  </Badge>
                </div>
                <p className="mt-1 text-xs leading-relaxed text-ink-dim">{server.name}</p>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Session tool usage (macOS `InspectorMcpTab` "本会话工具调用" parity) */}
      <section className="rounded-xl border border-border bg-surface p-3">
        <div className="mb-2">
          <h3 className="text-xs font-semibold text-ink">本会话工具调用</h3>
          <p className="mt-0.5 text-[11px] text-ink-dim">当前会话中各工具的调用统计</p>
        </div>

        {toolUsage.length === 0 ? (
          <p className="py-2 text-xs text-ink-dim">当前会话还没有工具调用记录。</p>
        ) : (
          <div className="flex flex-col gap-1.5">
            {toolUsage.map((summary) => (
              <div
                key={summary.name}
                className="flex items-center gap-2 rounded-lg border border-border bg-canvas/60 px-2.5 py-1.5"
              >
                <span className="truncate font-mono text-xs text-ink-muted">{summary.name}</span>
                <span className="flex-1" />
                {summary.running > 0 && <Badge variant="muted">运行 {summary.running}</Badge>}
                {summary.success > 0 && <Badge variant="success">成功 {summary.success}</Badge>}
                {summary.failed > 0 && <Badge variant="danger">失败 {summary.failed}</Badge>}
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}

/** macOS `InspectorMcpTab.ToolUsageSummary` parity (per-tool call counts). */
interface ToolUsageSummary {
  name: string;
  running: number;
  success: number;
  failed: number;
}

function aggregateToolUsage(transcript: TranscriptEntry[]): ToolUsageSummary[] {
  const map = new Map<string, ToolUsageSummary>();
  for (const entry of transcript) {
    for (const tool of entry.tools) {
      const summary =
        map.get(tool.toolName) ?? { name: tool.toolName, running: 0, success: 0, failed: 0 };
      if (tool.status === "running") summary.running += 1;
      else if (tool.status === "success") summary.success += 1;
      else summary.failed += 1;
      map.set(tool.toolName, summary);
    }
  }
  return [...map.values()].sort(
    (a, b) => b.running + b.success + b.failed - (a.running + a.success + a.failed),
  );
}

/** macOS `InspectorMcpTab.statusRow` parity: label + value with health dot. */
function StatusRow({
  title,
  value,
  ok,
  error,
}: {
  title: string;
  value: string;
  ok?: boolean;
  error?: string;
}) {
  return (
    <div className="flex flex-col gap-1 rounded-lg border border-border bg-canvas/60 px-2.5 py-1.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs text-ink-muted">{title}</span>
        <span className="flex min-w-0 items-center gap-1.5">
          {ok !== undefined && (
            <span
              className={cn("h-1.5 w-1.5 shrink-0 rounded-full", ok ? "bg-sage" : "bg-crimson")}
            />
          )}
          <span className="truncate font-mono text-[11px] text-ink">{value}</span>
        </span>
      </div>
      {error && error.length > 0 && (
        <p className="line-clamp-3 text-[10.5px] leading-relaxed text-crimson">{error}</p>
      )}
    </div>
  );
}


