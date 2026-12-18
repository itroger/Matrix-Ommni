import type { ToolCallItem } from "@matrix-agent/client-sdk";
import { createMemo, createSignal, Match, Show, Switch } from "solid-js";
import { Tone } from "../../components/Tone.tsx";
import { useApp } from "../../state/app-context.tsx";

type ToolCategory = "read" | "search" | "edit" | "shell" | "mcp" | "generic";

function classifyTool(name: string): ToolCategory {
  const n = name.toLowerCase();
  if (
    n.includes("read") ||
    n.includes("view") ||
    n.includes("cat") ||
    n.endsWith(".list") ||
    n.endsWith(".today")
  ) {
    return "read";
  }
  if (
    n.includes("grep") ||
    n.includes("glob") ||
    n.includes("search") ||
    n.includes("find") ||
    n === "git.status"
  ) {
    return "search";
  }
  if (n.includes("edit") || n.includes("write") || n.includes("patch")) {
    return "edit";
  }
  if (n.includes("bash") || n.includes("shell") || n.includes("exec") || n.includes("cmd")) {
    return "shell";
  }
  if (n.startsWith("apple.") || n.includes(".")) {
    return "mcp";
  }
  return "generic";
}

function summarizeArgs(args: Record<string, unknown>): string {
  const keys = [
    "command",
    "cmd",
    "filePath",
    "path",
    "workspacePath",
    "query",
    "pattern",
    "title",
    "url",
  ];
  for (const k of keys) {
    const val = args[k];
    if (Array.isArray(val) && val.length > 0) {
      return val.join(" ").slice(0, 76);
    }
    if (typeof val === "string" && val.trim()) {
      const clean = val.replace(/\s+/g, " ").trim();
      return clean.length > 76 ? `${clean.slice(0, 73)}...` : clean;
    }
  }
  const raw = JSON.stringify(args);
  if (raw === "{}") return "";
  return raw.length > 76 ? `${raw.slice(0, 73)}...` : raw;
}

function formatResultText(result: unknown): string {
  if (result === undefined || result === null) return "";
  if (typeof result === "string") return result.trim();
  if (typeof result === "object") {
    const rec = result as Record<string, unknown>;
    if (typeof rec.stdout === "string" && rec.stdout.trim()) return rec.stdout.trim();
    if (typeof rec.stderr === "string" && rec.stderr.trim()) return rec.stderr.trim();
    if (typeof rec.status === "string" && rec.status.trim()) return rec.status.trim();
    return JSON.stringify(result, null, 2);
  }
  return String(result);
}

/**
 * OpenCode V2 `packages/tui/src/routes/session/` specialized Tool Renderer:
 * - Compact single-line inline rows for Read / Search tools (click or Ctrl+O to expand)
 * - Heavy left-bordered terminal card for Shell / Bash commands
 * - Diff-accented card for Edit / Patch operations
 * - Clean MCP / Generic tool card with live duration
 */
export function ToolBlock(props: { tool: ToolCallItem }) {
  const app = useApp();
  const t = () => app.theme();
  const [localExpanded, setLocalExpanded] = createSignal(false);

  const expanded = createMemo(() => app.showToolDetails() || localExpanded());
  const category = createMemo(() => classifyTool(props.tool.toolName));

  const statusMeta = createMemo(() => {
    switch (props.tool.status) {
      case "running":
        return { icon: "⚡", color: t().warning, running: true };
      case "success":
        return { icon: "✓", color: t().success, running: false };
      case "error":
        return { icon: "✗", color: t().error, running: false };
    }
  });

  const durationLabel = createMemo(() => {
    const { startedAtMs, completedAtMs } = props.tool;
    if (!startedAtMs || !completedAtMs) return "";
    const ms = Math.max(0, completedAtMs - startedAtMs);
    return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${ms}ms`;
  });

  const targetSummary = createMemo(() => summarizeArgs(props.tool.args));
  const rawOutput = createMemo(() => formatResultText(props.tool.result));

  const truncatedOutput = createMemo(() => {
    const out = rawOutput();
    if (!out) return { text: "", hiddenLines: 0 };
    const lines = out.split("\n");
    const limit = expanded() ? 32 : 5;
    const sliced = lines.slice(0, limit).map((l) => (l.length > 128 ? `${l.slice(0, 125)}...` : l));
    return { text: sliced.join("\n"), hiddenLines: Math.max(0, lines.length - limit) };
  });

  return (
    <Switch>
      {/* 1. Compact Inline Read / Search Rows */}
      <Match
        when={
          (category() === "read" || category() === "search") &&
          props.tool.status !== "error" &&
          !expanded()
        }
      >
        <box
          width="100%"
          flexDirection="row"
          justifyContent="space-between"
          paddingLeft={1}
          onMouseDown={() => setLocalExpanded((v) => !v)}
        >
          <text fg={t().textMuted} wrapMode="none" truncate={true} flexShrink={1}>
            <Tone fg={statusMeta().running ? t().warning : t().textDim}>
              {category() === "read" ? "→ " : "✱ "}
            </Tone>
            <Tone fg={t().textMuted} bold={true}>
              {props.tool.toolName}
            </Tone>
            <Tone fg={t().textDim}>{targetSummary().length > 0 ? ` ${targetSummary()}` : ""}</Tone>
          </text>
          <Show when={durationLabel().length > 0}>
            <text fg={t().textDim} wrapMode="none" flexShrink={0}>
              {durationLabel()}
            </text>
          </Show>
        </box>
      </Match>

      {/* 2. Shell / Terminal Execution Block */}
      <Match when={category() === "shell"}>
        <box
          width="100%"
          flexDirection="column"
          border={["left"]}
          borderStyle="heavy"
          borderColor={
            props.tool.status === "error"
              ? t().error
              : statusMeta().running
                ? t().warning
                : t().border
          }
          backgroundColor={t().bgPanel}
          paddingX={2}
          paddingY={0}
          onMouseDown={() => setLocalExpanded((v) => !v)}
        >
          <box width="100%" flexDirection="row" justifyContent="space-between">
            <text fg={t().textBright} wrapMode="word" flexShrink={1}>
              <Tone fg={statusMeta().color} bold={true}>
                $
              </Tone>{" "}
              <b>{targetSummary() || props.tool.toolName}</b>
            </text>
            <text fg={t().textDim} wrapMode="none" flexShrink={0}>
              {statusMeta().running ? "running..." : durationLabel()}
            </text>
          </box>

          <Show when={truncatedOutput().text.length > 0}>
            <text fg={props.tool.status === "error" ? t().error : t().textDim} wrapMode="word">
              {truncatedOutput().text}
            </text>
          </Show>
          <Show when={truncatedOutput().hiddenLines > 0}>
            <text fg={t().textDim} wrapMode="none">
              … +{truncatedOutput().hiddenLines} lines (ctrl+o to expand)
            </text>
          </Show>
        </box>
      </Match>

      {/* 3. Generic / MCP / Edit Tool Block */}
      <Match when={true}>
        <box
          width="100%"
          flexDirection="column"
          border={["left"]}
          borderStyle={category() === "edit" ? "heavy" : "single"}
          borderColor={
            props.tool.status === "error"
              ? t().error
              : category() === "edit"
                ? t().secondary
                : t().border
          }
          backgroundColor={t().bgPanel}
          paddingX={2}
          onMouseDown={() => setLocalExpanded((v) => !v)}
        >
          <box width="100%" flexDirection="row" justifyContent="space-between">
            <text fg={statusMeta().color} wrapMode="none" truncate={true} flexShrink={1}>
              <b>
                {category() === "edit" ? "←" : statusMeta().icon} {props.tool.toolName}
              </b>
              <Tone fg={t().textMuted}>
                {targetSummary().length > 0 ? `  ${targetSummary()}` : ""}
              </Tone>
            </text>
            <Show when={durationLabel().length > 0}>
              <text fg={t().textDim} wrapMode="none" flexShrink={0}>
                {durationLabel()}
              </text>
            </Show>
          </box>

          <Show
            when={
              (expanded() || props.tool.status === "error") && truncatedOutput().text.length > 0
            }
          >
            <text fg={props.tool.status === "error" ? t().error : t().textDim} wrapMode="word">
              {truncatedOutput().text}
            </text>
          </Show>
        </box>
      </Match>
    </Switch>
  );
}
