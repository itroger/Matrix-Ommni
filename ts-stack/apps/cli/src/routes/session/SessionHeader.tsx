import { createMemo, Show } from "solid-js";
import { Tone } from "../../components/Tone.tsx";
import { useApp } from "../../state/app-context.tsx";

function formatShortTokens(n: number): string {
  if (!n || n <= 0) return "0";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

/**
 * OpenCode V2 `packages/tui/src/routes/session/header.tsx`:
 * `# Session Title` on left; live context token meter, Mode pill, and `◫ ctrl+b` toggle on right.
 */
export function SessionHeader() {
  const app = useApp();
  const t = () => app.theme();

  const title = createMemo(() => {
    const s = app.activeSession();
    if (!s) return "New Session";
    return s.title || `Session ${s.id.slice(0, 8)}`;
  });

  const usage = () => app.contextUsage();

  const contextColor = createMemo(() => {
    const pct = usage().percent;
    if (pct >= 85) return t().error;
    if (pct >= 65) return t().warning;
    return t().textMuted;
  });

  const modeLabel = createMemo(() =>
    app.mode() === "code" ? "CODE · OpenCode V2" : "CHAT · Mastra",
  );

  return (
    <box
      width="100%"
      height={2}
      flexShrink={0}
      flexDirection="row"
      justifyContent="space-between"
      alignItems="center"
      paddingX={2}
      border={["bottom"]}
      borderStyle="single"
      borderColor={t().borderSubtle}
      backgroundColor={t().bgPanel}
      gap={2}
    >
      <box flexDirection="row" alignItems="center" gap={1} flexShrink={1}>
        <text fg={app.activeModeColor()} wrapMode="none" flexShrink={0}>
          <b>#</b>
        </text>
        <text fg={t().textBright} wrapMode="none" truncate={true} flexShrink={1}>
          <b>{title()}</b>
        </text>
      </box>

      <box flexDirection="row" alignItems="center" gap={2} flexShrink={0}>
        <Show when={usage().usedTokens > 0}>
          <text fg={contextColor()} wrapMode="none" flexShrink={0}>
            {formatShortTokens(usage().usedTokens)}{" "}
            <Tone fg={t().textDim}>({usage().percent.toFixed(0)}%)</Tone>
          </text>
        </Show>

        <box onMouseDown={() => void app.toggleMode()} paddingX={1} backgroundColor={t().bgElement}>
          <text fg={app.activeModeColor()} wrapMode="none">
            <b>{modeLabel()}</b>
          </text>
        </box>

        <box
          onMouseDown={() => app.toggleSidebar()}
          paddingX={1}
          backgroundColor={app.sidebarOpen() ? t().bgElement : "transparent"}
        >
          <text fg={app.sidebarOpen() ? t().primary : t().textDim} wrapMode="none">
            {app.sidebarOpen() ? "◫" : "▭"} <Tone fg={t().textDim}>ctrl+b</Tone>
          </text>
        </box>
      </box>
    </box>
  );
}
