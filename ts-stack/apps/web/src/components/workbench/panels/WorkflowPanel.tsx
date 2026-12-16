import type { OmniClient } from "@matrix-agent/client-sdk";
import { RefreshIcon } from "@matrix-agent/markdown-renderer";
import type {
  WorkflowRunResult,
  WorkflowStreamEventEnvelope,
  WorkflowSummary,
} from "@matrix-agent/shared-types";
import { useCallback, useEffect, useMemo, useState } from "react";
import { cn } from "../../../lib/cn.ts";
import { Badge } from "../../ui/badge.tsx";
import { Button } from "../../ui/button.tsx";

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
      const stepId = lastRun.suspendedSteps?.[0]?.[0] ?? "approval-gate";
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
