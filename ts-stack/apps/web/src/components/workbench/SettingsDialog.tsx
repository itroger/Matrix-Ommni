import type { MCPToolSummary, OmniClient } from "@matrix-agent/client-sdk";
import { XIcon } from "@matrix-agent/markdown-renderer";
import type { InteractionMode, ModelTier, OmniHealthStatus } from "@matrix-agent/shared-types";
import { lazy, Suspense, useState } from "react";
import { cn } from "../../lib/cn.ts";
import {
  BooksIcon,
  BrainIcon,
  BranchIcon,
  NetworkNodesIcon,
  PulseIcon,
  PuzzleIcon,
  SFTerminalIcon,
  WaveformIcon,
} from "../icons.tsx";

const MemoryPanel = lazy(() =>
  import("./panels/MemoryPanel.tsx").then((m) => ({ default: m.MemoryPanel })),
);
const WorkflowsPanel = lazy(() =>
  import("./panels/WorkflowPanel.tsx").then((m) => ({ default: m.WorkflowsPanel })),
);
const RagPanel = lazy(() => import("./panels/RagPanel.tsx").then((m) => ({ default: m.RagPanel })));
const NetworkPanel = lazy(() =>
  import("./panels/NetworkPanel.tsx").then((m) => ({ default: m.NetworkPanel })),
);
const VoicePanel = lazy(() => import("./VoicePanel.tsx").then((m) => ({ default: m.VoicePanel })));
const McpPanel = lazy(() => import("./panels/McpPanel.tsx").then((m) => ({ default: m.McpPanel })));
const ObservabilityPanel = lazy(() =>
  import("./panels/ObservabilityPanel.tsx").then((m) => ({ default: m.ObservabilityPanel })),
);
const LogsPanel = lazy(() =>
  import("./panels/LogsPanel.tsx").then((m) => ({ default: m.LogsPanel })),
);

export type SettingsSection =
  "memory" | "workflows" | "rag" | "network" | "voice" | "mcp" | "observability" | "logs";

// Icons are the exact Apple SF Symbol vector outlines (regular weight,
// monochrome) for the macOS `SettingsSection.iconName` glyphs, so both
// clients render the identical glyph per section.
const SECTIONS: Array<{
  id: SettingsSection;
  label: string;
  hint: string;
  Icon: typeof BrainIcon;
}> = [
  { id: "memory", label: "记忆", hint: "用户画像与长期语义记忆", Icon: BrainIcon },
  { id: "workflows", label: "工作流", hint: "晨报与项目巡检流程", Icon: BranchIcon },
  { id: "rag", label: "知识库", hint: "本地文档入库与语义检索", Icon: BooksIcon },
  { id: "network", label: "协作", hint: "多智能体委派协作", Icon: NetworkNodesIcon },
  { id: "voice", label: "语音", hint: "STT / TTS 与实时语音流", Icon: WaveformIcon },
  { id: "mcp", label: "MCP", hint: "工具服务", Icon: PuzzleIcon },
  { id: "observability", label: "观测", hint: "Evals 质量评分与链路追踪", Icon: PulseIcon },
  { id: "logs", label: "日志", hint: "服务端运行日志流", Icon: SFTerminalIcon },
];

export interface SettingsDialogProps {
  client: OmniClient;
  mode: InteractionMode;
  mcpTools: MCPToolSummary[];
  workspacePath: string;
  modelTier: ModelTier;
  health: OmniHealthStatus | null;
  onPickFolder: () => Promise<{ path: string | null; cancelled: boolean }>;
  onClose: () => void;
}

function PanelLoadingFallback() {
  return (
    <div className="flex flex-1 items-center justify-center p-6 text-xs text-ink-dim">
      加载面板中…
    </div>
  );
}

/**
 * Claude-Style centered settings dialog. Hosts all capability panels
 * (Memory / Workflows / Knowledge Base / Agent Network / MCP /
 * Observability / Logs) lazily on demand so the right inspector drawer stays
 * focused on the active conversation diff.
 */
export function SettingsDialog({
  client,
  mode,
  mcpTools,
  workspacePath,
  modelTier,
  health,
  onPickFolder,
  onClose,
}: SettingsDialogProps) {
  const [section, setSection] = useState<SettingsSection>("memory");

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 px-4 backdrop-blur-[2px]"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="settings-dialog-title"
        className="flex h-[min(78vh,680px)] w-full max-w-3xl flex-col overflow-hidden rounded-2xl border border-border-strong/80 bg-sidebar shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex min-h-13 shrink-0 items-center justify-between gap-2 border-b border-border px-4 pt-[env(safe-area-inset-top)]">
          <h2 id="settings-dialog-title" className="text-sm font-semibold text-ink">
            设置
          </h2>
          <button
            type="button"
            onClick={onClose}
            className="flex h-7 w-7 items-center justify-center rounded-lg text-ink-dim transition-colors hover:bg-surface-hover hover:text-ink cursor-pointer"
            title="关闭设置 (Esc)"
          >
            <XIcon className="h-4 w-4" />
          </button>
        </div>

        <div className="flex min-h-0 flex-1">
          {/* Left Section Nav */}
          <nav className="w-44 shrink-0 space-y-0.5 overflow-y-auto border-r border-border bg-canvas/50 p-2">
            {SECTIONS.map((item) => {
              const active = section === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setSection(item.id)}
                  className={cn(
                    "flex w-full flex-col gap-0.5 rounded-xl px-2.5 py-2 text-left transition-colors cursor-pointer",
                    active
                      ? "bg-surface text-ink shadow-xs"
                      : "text-ink-muted hover:bg-surface-active/75 hover:text-ink",
                  )}
                >
                  <span className="flex flex-wrap items-center gap-1.5">
                    <item.Icon className="h-3.5 w-3.5 shrink-0" />
                    <span className={cn("text-xs font-medium", active && "text-terracotta")}>
                      {item.label}
                    </span>
                  </span>
                  <span className="text-[10px] leading-tight text-ink-dim">{item.hint}</span>
                </button>
              );
            })}
          </nav>

          {/* Panel Content (lazy-loaded per section) */}
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            <Suspense fallback={<PanelLoadingFallback />}>
              {section === "memory" ? (
                <MemoryPanel client={client} />
              ) : section === "workflows" ? (
                <WorkflowsPanel
                  client={client}
                  workspacePath={workspacePath}
                  modelTier={modelTier}
                />
              ) : section === "rag" ? (
                <RagPanel client={client} onPickFolder={onPickFolder} />
              ) : section === "network" ? (
                <NetworkPanel client={client} modelTier={modelTier} />
              ) : section === "voice" ? (
                <VoicePanel client={client} modelTier={modelTier} />
              ) : section === "mcp" ? (
                <McpPanel
                  client={client}
                  mode={mode}
                  mcpTools={mcpTools}
                  workspacePath={workspacePath}
                  health={health}
                />
              ) : section === "observability" ? (
                <ObservabilityPanel client={client} />
              ) : (
                <LogsPanel client={client} />
              )}
            </Suspense>
          </div>
        </div>
      </div>
    </div>
  );
}
