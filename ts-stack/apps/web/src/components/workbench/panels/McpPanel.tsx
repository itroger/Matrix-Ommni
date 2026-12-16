import type {
  MCPToolSummary,
  OmniClient,
  OpenCodeMCPServer,
  TranscriptEntry,
} from "@matrix-agent/client-sdk";
import { toolsFromParts } from "@matrix-agent/client-sdk";
import { RefreshIcon, TerminalIcon } from "@matrix-agent/markdown-renderer";
import type { InteractionMode, OmniHealthStatus } from "@matrix-agent/shared-types";
import { useCallback, useEffect, useMemo, useState } from "react";
import { cn } from "../../../lib/cn.ts";
import { useOmniWorkbenchStore } from "../../../state/omni-workbench-store.ts";
import { Badge } from "../../ui/badge.tsx";
import { Button } from "../../ui/button.tsx";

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
  health: OmniHealthStatus | null;
}) {
  const [servers, setServers] = useState<OpenCodeMCPServer[] | null>(null);

  // Tool-call usage for the active transcript. Subscribe to a compact string
  // key of tool names/statuses so per-token text/reasoning SSE deltas never
  // re-render McpPanel or re-run aggregateToolUsage.
  const toolUsageKey = useOmniWorkbenchStore((s) => {
    let key = "";
    for (const entry of s.transcript) {
      for (const tool of toolsFromParts(entry.parts)) {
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
          <Badge variant="chat">Mastra 主控</Badge>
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
              仅用于委派及原生命令；日常编程由 Mastra 执行
            </p>
          </div>
          <div className="flex items-center gap-1.5">
            <Badge variant="muted">可选委派</Badge>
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
    for (const tool of toolsFromParts(entry.parts)) {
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
