import { useTerminalDimensions } from "@opentui/solid";
import { createMemo, Show } from "solid-js";
import { Tone } from "../components/Tone.tsx";
import { useApp } from "../state/app-context.tsx";
import { Layout } from "./layout.ts";

export function Toast() {
  const app = useApp();
  const dims = useTerminalDimensions();
  const t = () => app.theme();

  const rightOffset = createMemo(() => {
    const sidebarVisibleDocked =
      app.route() === "session" &&
      app.sidebarOpen() &&
      dims().width >= Layout.WIDE_TERMINAL_THRESHOLD;
    return sidebarVisibleDocked ? Layout.SESSION_SIDEBAR_WIDTH + 2 : 2;
  });

  const accent = createMemo(() => {
    const n = app.notice();
    if (!n) return t().info;
    switch (n.level) {
      case "success":
        return t().success;
      case "warn":
        return t().warning;
      case "error":
        return t().error;
      default:
        return t().info;
    }
  });

  return (
    <Show when={Boolean(app.notice())}>
      <box
        position="absolute"
        top={2}
        right={rightOffset()}
        maxWidth={52}
        zIndex={65}
        border={["left"]}
        borderStyle="heavy"
        borderColor={accent()}
        backgroundColor={t().bgPanel}
        shouldFill={true}
        paddingLeft={2}
        paddingRight={2}
        paddingTop={1}
        paddingBottom={1}
        flexDirection="column"
      >
        <Show when={Boolean(app.notice()?.title)}>
          <text fg={t().textBright} wrapMode="none">
            <b>{app.notice()?.title}</b>
          </text>
        </Show>
        <text fg={t().text} wrapMode="word">
          <Tone fg={accent()}>● </Tone>
          {app.notice()?.text}
        </text>
      </box>
    </Show>
  );
}
