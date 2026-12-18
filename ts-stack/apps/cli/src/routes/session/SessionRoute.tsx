import { useTerminalDimensions } from "@opentui/solid";
import { createMemo, Show } from "solid-js";
import { ApprovalPrompt } from "../../components/ApprovalPrompt.tsx";
import { FormPrompt } from "../../components/FormPrompt.tsx";
import { PromptComposer } from "../../components/PromptComposer.tsx";
import { useApp } from "../../state/app-context.tsx";
import { Layout } from "../../ui/layout.ts";
import { SessionHeader } from "./SessionHeader.tsx";
import { Sidebar } from "./Sidebar.tsx";
import { Transcript } from "./Transcript.tsx";

/**
 * OpenCode V2 `packages/tui/src/routes/session/index.tsx` faithful split-pane layout:
 * - Main Column: SessionHeader + Transcript + Inline ApprovalPrompt + PromptComposer (whose bottom row hosts the Knight Rider loading bar + `esc interrupt`)
 * - Right Column: Docked Sidebar on wide terminals (`>= 116` cols) or overlay drawer on narrow terminals
 */
export function SessionRoute() {
  const app = useApp();
  const dims = useTerminalDimensions();
  const t = () => app.theme();

  const isWide = createMemo(() => dims().width >= Layout.WIDE_TERMINAL_THRESHOLD);

  return (
    <box width="100%" height="100%" flexDirection="row" backgroundColor={t().bg}>
      <box
        flexGrow={1}
        flexShrink={1}
        height="100%"
        flexDirection="column"
        backgroundColor={t().bg}
      >
        <SessionHeader />

        <Transcript />

        <Show when={app.pendingApprovals().length > 0}>
          <box width="100%" paddingX={2} paddingBottom={1}>
            <ApprovalPrompt
              request={app.pendingApprovals()[0]!}
              queueCount={app.pendingApprovals().length}
            />
          </box>
        </Show>

        <Show when={app.pendingApprovals().length === 0 && app.pendingForms().length > 0}>
          <box width="100%" paddingX={2} paddingBottom={1}>
            <FormPrompt form={app.pendingForms()[0]!} queueCount={app.pendingForms().length} />
          </box>
        </Show>

        <box width="100%" flexShrink={0} paddingX={2} paddingBottom={1}>
          <PromptComposer variant="session" />
        </box>
      </box>

      <Show when={app.sidebarOpen() && isWide()}>
        <Sidebar overlay={false} />
      </Show>

      <Show when={app.sidebarOpen() && !isWide()}>
        <Sidebar overlay={true} />
      </Show>
    </box>
  );
}
