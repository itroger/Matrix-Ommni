import { CheckIcon, XIcon } from "@matrix-agent/markdown-renderer";
import type { ApprovalDecision, ApprovalRequest } from "@matrix-agent/shared-types";
import { memo } from "react";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";

const riskLabels = { low: "低风险", medium: "中风险", high: "高风险", critical: "极高风险" };
const fieldLabels = new Map([
  ["command", "执行命令"],
  ["filePath", "文件路径"],
  ["path", "路径"],
  ["cwd", "工作目录"],
  ["args", "调用参数"],
  ["resources", "申请访问的资源"],
  ["content", "内容"],
  ["title", "标题"],
  ["start", "开始时间"],
  ["end", "结束时间"],
  ["location", "地点"],
  ["notes", "备注"],
  ["original", "原文"],
  ["replacement", "替换内容"],
]);

export interface ApprovalBannerProps {
  request: ApprovalRequest;
  queueCount: number;
  onDecision: (approvalId: string, decision: ApprovalDecision) => void;
}

/** Memoized: keeps the banner out of ConversationStage's per-token renders. */
export const ApprovalBanner = memo(function ApprovalBanner({
  request,
  queueCount,
  onDecision,
}: ApprovalBannerProps) {
  const { engine, toolName, payload, summary, riskLevel } = request;
  const { args, resources } = payload;
  const isToolCall = engine === "mastra" && args !== undefined;
  const input = isToolCall ? args : payload;
  const fields =
    input && typeof input === "object" && !Array.isArray(input)
      ? Object.entries(input)
      : [["args", input] as const];
  const targets = engine === "opencode" && Array.isArray(resources) ? resources.map(String) : [];
  const generatedSummary =
    engine === "opencode"
      ? `OpenCode permission: ${toolName}${targets.length ? ` (${targets.join(", ")})` : ""}`
      : isToolCall
        ? `Execute tool "${toolName}" with args: ${JSON.stringify(args).slice(0, 180)}`
        : `${toolName} ${JSON.stringify(payload).slice(0, 400)}`;
  const details =
    engine === "opencode"
      ? [
          ...Array.from(new Set(targets)).map((target) => ["resources", target] as const),
          ...fields.filter(([key]) => key !== "resources" && fieldLabels.has(key)),
        ]
      : fields;

  const riskVariant =
    request.riskLevel === "critical" || request.riskLevel === "high"
      ? "danger"
      : request.riskLevel === "medium"
        ? "warning"
        : "muted";

  return (
    <section
      aria-label="操作授权"
      className="mx-auto mb-3 w-full min-w-0 max-w-3xl rounded-xl border border-terracotta/45 bg-surface px-4 py-3 shadow-lg"
    >
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-sm font-semibold text-ink">需要你的授权</h3>
        <Badge variant={riskVariant}>{riskLabels[riskLevel]}</Badge>
        {queueCount > 1 && (
          <span className="ml-auto text-xs text-ink-muted">第 1 项，共 {queueCount} 项</span>
        )}
      </div>

      <div className="mt-2 max-h-[32dvh] overflow-y-auto text-sm text-ink [overflow-wrap:anywhere]">
        <p>
          {engine === "mastra" &&
          (toolName === "apple_calendar_create" || toolName === "apple.calendar.create") ? (
            <>
              在 Mac 默认日历新建日程（未注明时区时按 Mac 本地时间）
              {!fields.some(([key]) => key === "end") && (
                <span className="block">未指定结束时间，默认持续 30 分钟。</span>
              )}
            </>
          ) : (
            <>
              {engine === "opencode" ? "OpenCode" : "Mastra"} 请求使用 <code>{toolName}</code>
            </>
          )}
        </p>
        {summary && summary !== generatedSummary && (
          <p className="mt-1 whitespace-pre-wrap">{summary}</p>
        )}
        {details.length > 0 && (
          <dl className="mt-2 space-y-2 rounded-lg border border-border bg-sidebar px-3 py-2 text-xs">
            {details.map(([key, value]) => (
              <div key={key === "resources" ? `resources:${value}` : key}>
                <dt className="text-ink-muted">{fieldLabels.get(key) ?? key}</dt>
                <dd className="mt-0.5 whitespace-pre-wrap font-mono" dir="auto">
                  {typeof value === "string" && value.trim()
                    ? value
                    : JSON.stringify(value, null, 2)}
                </dd>
              </div>
            ))}
          </dl>
        )}
      </div>

      <p className="mt-3 text-xs text-ink-muted">
        选择“会话内允许”后，本会话中相同授权范围的请求将自动通过。
      </p>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <Button variant="primary" size="sm" onClick={() => onDecision(request.id, "approve_once")}>
          <CheckIcon className="h-3.5 w-3.5" />
          仅允许一次
        </Button>
        <Button
          variant="secondary"
          size="sm"
          onClick={() => onDecision(request.id, "approve_session")}
        >
          会话内允许
        </Button>
        <Button variant="danger" size="sm" onClick={() => onDecision(request.id, "deny")}>
          <XIcon className="h-3.5 w-3.5" />
          拒绝
        </Button>
      </div>
    </section>
  );
});
