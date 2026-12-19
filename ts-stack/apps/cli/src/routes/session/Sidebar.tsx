import os from "node:os";
import path from "node:path";
import {
  type CodeDiffPayload,
  localMlxChannelLabel,
  localMlxRuntimeState,
} from "@matrix-agent/shared-types";
import { createMemo, For, Show } from "solid-js";
import { Tone } from "../../components/Tone.tsx";
import { useApp } from "../../state/app-context.tsx";
import { Layout } from "../../ui/layout.ts";

function shortenPath(p: string): string {
  const home = os.homedir();
  if (home && p.startsWith(home)) {
    return `~${p.slice(home.length) || "/"}`;
  }
  return p;
}

function buildProgressBar(percent: number, cells = 18): { filled: string; empty: string } {
  const clamped = Math.max(0, Math.min(100, percent));
  const filledCount = Math.round((clamped / 100) * cells);
  return {
    filled: "▰".repeat(filledCount),
    empty: "▱".repeat(Math.max(0, cells - filledCount)),
  };
}

function countDiffStats(diff: CodeDiffPayload): { additions: number; deletions: number } {
  if (typeof diff.additions === "number" && typeof diff.deletions === "number") {
    return { additions: diff.additions, deletions: diff.deletions };
  }
  let additions = 0;
  let deletions = 0;
  for (const line of diff.unifiedDiff.split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++")) additions += 1;
    else if (line.startsWith("-") && !line.startsWith("---")) deletions += 1;
  }
  return { additions, deletions };
}

/**
 * OpenCode V2 `packages/tui/src/routes/session/sidebar.tsx`:
 * - Context Window segmented meter + Token In/Out breakdown
 * - Dual-Core Engine & Local MLX status
 * - Modified Files (+additions / -deletions)
 * - MCP Tools & Gateway footer
 */
export function Sidebar(props: { overlay?: boolean }) {
  const app = useApp();
  const t = () => app.theme();
  const h = () => app.health();
  const usage = () => app.contextUsage();
  const mlx = () => localMlxRuntimeState(h()?.services);

  const bar = createMemo(() => buildProgressBar(usage().percent, 18));
  const barColor = createMemo(() => {
    if (usage().percent >= 85) return t().error;
    if (usage().percent >= 65) return t().warning;
    return t().primary;
  });

  const connDot = createMemo(() => {
    const st = app.connectionState();
    if (st === "connected") return { dot: "●", label: "Connected", color: t().success };
    if (st === "reconnecting") return { dot: "◌", label: "Reconnecting", color: t().warning };
    return { dot: "◌", label: "Connecting", color: t().secondary };
  });

  return (
    <box
      width={Layout.SESSION_SIDEBAR_WIDTH}
      height="100%"
      flexShrink={0}
      position={props.overlay ? "absolute" : "relative"}
      right={props.overlay ? 0 : undefined}
      top={props.overlay ? 0 : undefined}
      zIndex={props.overlay ? 35 : undefined}
      border={["left"]}
      borderStyle="single"
      borderColor={t().border}
      backgroundColor={t().bgPanel}
      paddingX={2}
      paddingY={1}
      flexDirection="column"
      justifyContent="space-between"
    >
      <scrollbox width="100%" flexGrow={1} scrollY={true} scrollX={false}>
        <box width="100%" flexDirection="column" gap={1}>
          {/* Section 1: Context Window Meter (OpenCode V2 style) */}
          <box width="100%" flexDirection="column" gap={0}>
            <text fg={t().textBright} wrapMode="none">
              <b>Context</b>
            </text>

            <text fg={barColor()} wrapMode="none">
              {bar().filled}
              <Tone fg={t().border}>{bar().empty}</Tone>{" "}
              <Tone fg={t().textMuted}>{usage().percent.toFixed(1)}%</Tone>
            </text>

            <text fg={t().textMuted} wrapMode="none" truncate={true}>
              {usage().usedTokens.toLocaleString()} / {Math.round(usage().contextLimit / 1000)}k
              tokens
            </text>

            <text fg={t().textDim} wrapMode="none" truncate={true}>
              In {(usage().inputTokens / 1000).toFixed(1)}k · Out{" "}
              {(usage().outputTokens / 1000).toFixed(1)}k
            </text>
          </box>

          {/* Section 2: Dual-Core Engine & MLX */}
          <box
            width="100%"
            flexDirection="column"
            paddingTop={1}
            border={["top"]}
            borderStyle="single"
            borderColor={t().borderSubtle}
            gap={0}
          >
            <text fg={t().textBright} wrapMode="none">
              <b>Dual-Core Engine</b>
            </text>
            <text fg={app.activeModeColor()} wrapMode="none" truncate={true}>
              ● Matrix
            </text>
            <text fg={t().textMuted} wrapMode="none">
              Tier: <Tone fg={t().textBright}>{app.modelTier()}</Tone>
            </text>
            <text fg={t().textDim} wrapMode="none">
              PG: {h()?.services.postgres.ok ? "ok" : "offline"} · MLX:{" "}
              {mlx().ready ? `ready (${localMlxChannelLabel(mlx())})` : "standby"}
            </text>
          </box>

          {/* Section 3: Modified Files (+additions / -deletions) */}
          <box
            width="100%"
            flexDirection="column"
            paddingTop={1}
            border={["top"]}
            borderStyle="single"
            borderColor={t().borderSubtle}
            gap={0}
          >
            <box width="100%" flexDirection="row" justifyContent="space-between">
              <text fg={t().textBright} wrapMode="none">
                <b>Modified Files</b>
              </text>
              <text fg={t().textDim} wrapMode="none">
                {app.sessionDiffs().length}
              </text>
            </box>

            <Show
              when={app.sessionDiffs().length > 0}
              fallback={
                <text fg={t().textDim} wrapMode="none">
                  No modified files
                </text>
              }
            >
              <For each={app.sessionDiffs().slice(0, 10)}>
                {(d) => {
                  const stats = countDiffStats(d);
                  return (
                    <box width="100%" flexDirection="row" justifyContent="space-between" gap={1}>
                      <text fg={t().textMuted} wrapMode="none" truncate={true} flexShrink={1}>
                        <Tone fg={t().warning} bold={true}>
                          M{" "}
                        </Tone>
                        {path.basename(d.filePath)}
                      </text>
                      <text fg={t().textDim} wrapMode="none" flexShrink={0}>
                        <Tone fg={t().diffAddedSign}>+{stats.additions}</Tone>{" "}
                        <Tone fg={t().diffRemovedSign}>-{stats.deletions}</Tone>
                      </text>
                    </box>
                  );
                }}
              </For>
            </Show>
          </box>

          {/* Section 4: MCP Tools */}
          <box
            width="100%"
            flexDirection="column"
            paddingTop={1}
            border={["top"]}
            borderStyle="single"
            borderColor={t().borderSubtle}
            gap={0}
          >
            <box width="100%" flexDirection="row" justifyContent="space-between">
              <text fg={t().textBright} wrapMode="none">
                <b>MCP Tools</b>
              </text>
              <text fg={t().textDim} wrapMode="none">
                {app.mcpTools().length}
              </text>
            </box>

            <Show
              when={app.mcpTools().length > 0}
              fallback={
                <text fg={t().textDim} wrapMode="none">
                  No MCP tools loaded
                </text>
              }
            >
              <For each={app.mcpTools().slice(0, 8)}>
                {(tool) => (
                  <box width="100%" flexDirection="row" justifyContent="space-between" gap={1}>
                    <text fg={t().textMuted} wrapMode="none" truncate={true} flexShrink={1}>
                      <Tone fg={t().success}>● </Tone>
                      {tool.name}
                    </text>
                    <text fg={t().textDim} wrapMode="none" flexShrink={0}>
                      {tool.riskLevel}
                    </text>
                  </box>
                )}
              </For>
            </Show>
          </box>
        </box>
      </scrollbox>

      {/* Bottom Gateway Footer */}
      <box
        width="100%"
        flexShrink={0}
        paddingTop={1}
        border={["top"]}
        borderStyle="single"
        borderColor={t().borderSubtle}
        flexDirection="column"
        gap={0}
      >
        <text fg={t().textMuted} wrapMode="none" truncate={true}>
          {shortenPath(app.activeSession()?.workspacePath ?? app.options.directory)}
        </text>
        <text fg={connDot().color} wrapMode="none" truncate={true}>
          {connDot().dot}{" "}
          <Tone fg={t().textDim}>
            {connDot().label} · {app.client.baseUrl.replace(/^https?:\/\//, "")}
          </Tone>
        </text>
      </box>
    </box>
  );
}
