import { useTerminalDimensions } from "@opentui/solid";
import { createMemo, Show } from "solid-js";
import { CLI_VERSION } from "../cli-args.ts";
import { Logo } from "../components/Logo.tsx";
import { PromptComposer } from "../components/PromptComposer.tsx";
import { Tone } from "../components/Tone.tsx";
import { useApp } from "../state/app-context.tsx";
import { Layout } from "../ui/layout.ts";

export function HomeRoute() {
  const app = useApp();
  const dims = useTerminalDimensions();
  const t = () => app.theme();

  const connLabel = createMemo(() => {
    const st = app.connectionState();
    if (st === "connected") return { dot: "●", text: "Connected", color: t().success };
    if (st === "reconnecting") return { dot: "◌", text: "Reconnecting", color: t().warning };
    return { dot: "◌", text: "Connecting", color: t().secondary };
  });

  return (
    <box width="100%" height="100%" flexDirection="column" backgroundColor={t().bg}>
      <box
        width="100%"
        flexGrow={1}
        flexDirection="column"
        alignItems="center"
        paddingLeft={dims().width < 44 ? 1 : 2}
        paddingRight={dims().width < 44 ? 1 : 2}
      >
        <box flexGrow={1} minHeight={0} />
        <box height={2} minHeight={0} flexShrink={1} />
        <box flexShrink={0}>
          <Logo />
        </box>
        <box height={1} flexShrink={0} />
        <box
          width="100%"
          maxWidth={Layout.HOME_MAX_WIDTH}
          zIndex={10}
          paddingTop={1}
          flexShrink={0}
        >
          <PromptComposer variant="home" />
        </box>
        <box flexGrow={1} minHeight={0} />
      </box>

      <Show when={dims().height >= 14 && dims().width >= 44}>
        <box
          width="100%"
          paddingTop={dims().height < 16 ? 0 : 1}
          paddingBottom={dims().height < 16 ? 0 : 1}
          paddingLeft={2}
          paddingRight={2}
          flexDirection="row"
          flexShrink={0}
          gap={2}
        >
          <box
            gap={1}
            flexDirection="row"
            flexShrink={0}
            onMouseUp={() => {
              app.setActiveModal("status");
              void app.refreshStatus();
            }}
          >
            <text fg={t().textBright} wrapMode="none">
              <Tone fg={connLabel().color}>{connLabel().dot} </Tone>
              {app.mcpTools().length} MCP
            </text>
            <Show when={dims().width >= 64}>
              <text fg={t().textDim} wrapMode="none">
                /status
              </text>
            </Show>
          </box>

          <box flexGrow={1} />

          <Show when={dims().width >= 64}>
            <box flexShrink={0}>
              <text fg={t().textDim} wrapMode="none">
                Matrix Agent v{CLI_VERSION}
              </text>
            </box>
          </Show>
        </box>
      </Show>
    </box>
  );
}
