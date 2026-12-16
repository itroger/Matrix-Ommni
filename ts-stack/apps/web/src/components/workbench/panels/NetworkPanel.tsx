import type { OmniClient } from "@matrix-agent/client-sdk";
import { RefreshIcon } from "@matrix-agent/markdown-renderer";
import type {
  AgentNetworkRunResult,
  AgentNetworkStreamEvent,
  SpecialistAgentInfo,
} from "@matrix-agent/shared-types";
import { useCallback, useEffect, useRef, useState } from "react";
import { Badge } from "../../ui/badge.tsx";
import { Button } from "../../ui/button.tsx";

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
