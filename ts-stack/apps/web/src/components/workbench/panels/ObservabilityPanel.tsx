import type { OmniClient } from "@matrix-agent/client-sdk";
import { RefreshIcon } from "@matrix-agent/markdown-renderer";
import type { EvalSummary } from "@matrix-agent/shared-types";
import { useCallback, useEffect, useState } from "react";
import { cn } from "../../../lib/cn.ts";
import { Badge } from "../../ui/badge.tsx";
import { Button } from "../../ui/button.tsx";

// =============================================================================
// 5. Observability Panel (Mastra Evals)
// =============================================================================

export function ObservabilityPanel({ client }: { client: OmniClient }) {
  const [evals, setEvals] = useState<EvalSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const evalData = await client.getEvalsSummary(20);
      setEvals(evalData);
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
    </div>
  );
}
