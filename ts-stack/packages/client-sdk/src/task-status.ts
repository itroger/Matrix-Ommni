import type { TranscriptEntry } from "./omni-transcript.ts";

const phases: Record<string, string> = {
  project_structure: "分析代码结构",
  project_edit: "编辑文件",
  project_test: "执行命令",
  delegate_opencode: "委派 OpenCode",
  mastra_workspace_read_file: "读取文件",
  mastra_workspace_list_files: "浏览目录",
  image_generate: "生成图片",
};

export function taskStatus(state: {
  transcript: TranscriptEntry[];
  activeSession: { id: string } | null;
  pendingApprovals: { sessionId: string }[];
  pendingForms: { sessionId: string }[];
  pendingTurns: number;
}): string {
  const active = (item: { sessionId: string }) => item.sessionId === state.activeSession?.id;
  const queued = state.pendingTurns ? ` · 排队 ${state.pendingTurns}` : "";
  if (state.pendingApprovals.some(active)) return `等待审批${queued}`;
  if (state.pendingForms.some(active)) return `等待回答${queued}`;
  const entry = state.transcript.findLast((item) => item.role === "assistant" && item.streaming);
  const tool = entry?.parts.findLast((part) => part.kind === "tool" && part.status === "running");
  if (tool?.kind === "tool") return (phases[tool.toolName] ?? "执行工具") + queued;
  return (entry?.mode === "code" ? "编程中" : "思考中") + queued;
}
