import {
  type AgentNetworkStreamResult,
  type MastraNetworkChunk,
  type OmniClient,
  streamNetworkTask,
} from "@matrix-agent/client-sdk";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { errorMessage } from "../../../lib/query-client.ts";
import { queryKeys } from "../../../queries/keys.ts";
import { Badge } from "../../ui/badge.tsx";
import { Button } from "../../ui/button.tsx";

// =============================================================================
// 4. Agent Network Panel (Mastra Multi-Agent Collaboration)
// =============================================================================

export function NetworkPanel({ client, modelTier }: { client: OmniClient; modelTier: string }) {
  const [task, setTask] = useState("");
  const [streamingText, setStreamingText] = useState("");
  const [liveDelegations, setLiveDelegations] = useState<
    Array<{
      id: string;
      agent: string;
      status: "running" | "done";
      preview: string;
    }>
  >([]);
  const [result, setResult] = useState<AgentNetworkStreamResult | null>(null);
  const [showTrace, setShowTrace] = useState(false);
  const abortRef = useRef<AbortController | null>(null);

  const agentsQuery = useQuery({
    queryKey: queryKeys.networkAgents(client.baseUrl),
    queryFn: () => client.listNetworkAgents(),
  });
  const agents = agentsQuery.data?.agents ?? [];
  const loading = agentsQuery.isPending;

  const runMutation = useMutation({
    mutationFn: async (trimmedTask: string) => {
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      try {
        const res = await streamNetworkTask(
          client.getMastraClient(),
          { task: trimmedTask, modelTier },
          (chunk: MastraNetworkChunk) => {
            const event = chunk as unknown as {
              type: string;
              payload?: Record<string, unknown>;
              runId?: string;
            };
            const payload = event.payload ?? {};
            if (event.type === "routing-agent-text-delta") {
              const delta = typeof payload.text === "string" ? payload.text : "";
              if (delta) setStreamingText((prev) => prev + delta);
            } else if (event.type === "agent-execution-start") {
              const agent =
                typeof payload.agentId === "string" ? payload.agentId : "unknown-agent";
              const id =
                (typeof payload.runId === "string" && payload.runId) ||
                `${agent}-${Date.now()}`;
              setLiveDelegations((prev) => [
                ...prev,
                { id, agent, status: "running", preview: "" },
              ]);
            } else if (event.type === "agent-execution-event-text-delta") {
              const inner = payload as {
                type?: string;
                payload?: { text?: string };
                text?: string;
              };
              const delta =
                inner.type === "text-delta"
                  ? (inner.payload?.text ?? inner.text ?? "")
                  : "";
              const stepId =
                (typeof (inner as { runId?: string }).runId === "string"
                  ? (inner as { runId?: string }).runId
                  : undefined) ??
                (typeof payload.runId === "string" ? payload.runId : undefined);
              if (!delta) return;
              setLiveDelegations((prev) =>
                prev.map((item) =>
                  (stepId && item.id === stepId) ||
                  (!stepId && item.status === "running")
                    ? { ...item, preview: item.preview + delta }
                    : item,
                ),
              );
            } else if (event.type === "agent-execution-end") {
              const stepId = typeof payload.runId === "string" ? payload.runId : undefined;
              const agent = typeof payload.agentId === "string" ? payload.agentId : undefined;
              const output = payload.result;
              setLiveDelegations((prev) =>
                prev.map((item) =>
                  (stepId && item.id === stepId) ||
                  (!stepId && agent && item.agent === agent && item.status === "running")
                    ? {
                        ...item,
                        status: "done",
                        preview:
                          typeof output === "string"
                            ? output
                            : output !== undefined
                              ? JSON.stringify(output)
                              : item.preview,
                      }
                    : item,
                ),
              );
            }
          },
          controller.signal,
        );
        return res;
      } catch (err) {
        if (controller.signal.aborted) return null;
        throw err;
      } finally {
        if (abortRef.current === controller) {
          abortRef.current = null;
        }
      }
    },
    onMutate: () => {
      setResult(null);
      setStreamingText("");
      setLiveDelegations([]);
    },
    onSuccess: (res) => {
      if (res) setResult(res);
    },
  });

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  const running = runMutation.isPending;
  const error = agentsQuery.error ?? runMutation.error;

  const handleStop = () => {
    abortRef.current?.abort();
    abortRef.current = null;
  };

  const handleRun = () => {
    const trimmed = task.trim();
    if (!trimmed) return;
    runMutation.mutate(trimmed);
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto p-3.5">
      {error && (
        <div className="rounded-lg border border-crimson/30 bg-crimson/10 px-3 py-2 text-xs text-crimson">
          {errorMessage(error, "多智能体协作操作失败")}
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
              <div key={ag.id} className="rounded-lg border border-border bg-canvas/70 px-2.5 py-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono text-xs font-medium text-ink">{ag.name}</span>
                  <span className="text-[11px] text-ink-dim">{ag.role}</span>
                </div>
                <p className="mt-1 text-[11px] text-ink-muted">{ag.capabilities.join(" · ")}</p>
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
            Mastra 原生 agent.network() 流式推送委派过程 · 自动记录 OTel Trace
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
              onClick={handleRun}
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
              {result.evaluation && (
                <Badge variant="success">
                  总评 {(result.evaluation.scores.overall * 100).toFixed(0)}分
                </Badge>
              )}
              <span className="font-mono text-[10px] text-ink-dim">
                {(result.durationMs / 1000).toFixed(1)}s
                {result.traceId ? ` · trace ${result.traceId.slice(0, 8)}` : ""}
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
