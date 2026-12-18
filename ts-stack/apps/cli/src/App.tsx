import type { OmniClient } from "@matrix-agent/client-sdk";
import { useKeyboard, useRenderer, useTerminalDimensions } from "@opentui/solid";
import { Match, onCleanup, onMount, Switch } from "solid-js";
import type { CliOptions } from "./cli-args.ts";
import { Dialogs } from "./components/Dialogs.tsx";
import { HomeRoute } from "./routes/HomeRoute.tsx";
import { SessionRoute } from "./routes/session/SessionRoute.tsx";
import { AppProvider, useApp } from "./state/app-context.tsx";
import { isEscapeKey, isEscapeSequence } from "./ui/keys.ts";
import { Layout } from "./ui/layout.ts";
import { Toast } from "./ui/Toast.tsx";

function OmniShell() {
  const app = useApp();
  const dims = useTerminalDimensions();
  const renderer = useRenderer();

  const handleGlobalEscape = (): boolean => {
    if (app.leaderActive()) {
      app.cancelLeader();
      renderer.requestRender();
      return true;
    }

    if (app.activeModal() !== "none") {
      app.setActiveModal("none");
      renderer.requestRender();
      return true;
    }

    if (app.pendingApprovals().length > 0) {
      const first = app.pendingApprovals()[0];
      if (first) void app.replyApproval(first.id, "deny", "Cancelled via Esc");
      renderer.requestRender();
      return true;
    }

    if (app.pendingForms().length > 0) {
      const first = app.pendingForms()[0];
      if (first) void app.cancelForm(first.id, "Cancelled via Esc from CLI");
      renderer.requestRender();
      return true;
    }

    if (
      app.route() === "session" &&
      app.sidebarOpen() &&
      dims().width < Layout.WIDE_TERMINAL_THRESHOLD
    ) {
      app.setSidebarOpen(false);
      renderer.requestRender();
      return true;
    }

    if (app.isRunning()) {
      void app.interruptActiveSession();
      renderer.requestRender();
      return true;
    }

    return false;
  };

  onMount(() => {
    const seqHandler = (sequence: string): boolean => {
      // Handle Escape at the raw-sequence layer as well as the parsed keypress
      // layer. Some terminals/tmux setups delay or swallow the parsed Escape
      // event, which previously made `esc interrupt` unreliable.
      if (isEscapeSequence(sequence)) {
        return handleGlobalEscape();
      }
      return false;
    };
    renderer.prependInputHandler(seqHandler);
    onCleanup(() => {
      renderer.removeInputHandler(seqHandler);
    });
  });

  useKeyboard((key) => {
    if (key.ctrl && key.name === "c") {
      if (app.activeModal() === "none") {
        app.quitApp();
      }
      return;
    }

    if (isEscapeKey(key)) {
      if (handleGlobalEscape()) {
        key.preventDefault?.();
        key.stopPropagation?.();
      }
      return;
    }

    // Leader key sequence (`Ctrl+X <key>`)
    if (app.leaderActive()) {
      key.preventDefault?.();
      key.stopPropagation?.();
      app.cancelLeader();

      switch (key.name) {
        case "n":
          app.startFreshSession();
          return;
        case "l":
        case "s":
          app.setActiveModal("sessions");
          void app.refreshSessions();
          return;
        case "m":
          app.setActiveModal("tiers");
          return;
        case "b":
          app.toggleSidebar();
          return;
        case "t":
          app.setActiveModal("themes");
          return;
        case "h":
          app.setRoute("home");
          return;
        case "o":
          app.toggleToolDetails();
          return;
        case "i":
          app.setActiveModal("status");
          void app.refreshStatus();
          return;
        case "q":
          app.quitApp();
          return;
        default:
          return;
      }
    }

    if (key.ctrl && key.name === "x" && app.activeModal() === "none") {
      key.preventDefault?.();
      key.stopPropagation?.();
      app.activateLeader();
      return;
    }

    if (key.ctrl && key.name === "p" && app.activeModal() === "none") {
      key.preventDefault?.();
      key.stopPropagation?.();
      app.setActiveModal("command");
      return;
    }

    if (app.activeModal() === "none") {
      if (key.ctrl && key.name === "b") {
        key.preventDefault?.();
        app.toggleSidebar();
        return;
      }
      if (key.ctrl && key.name === "o") {
        key.preventDefault?.();
        app.toggleToolDetails();
        return;
      }
      if (key.ctrl && key.name === "s") {
        key.preventDefault?.();
        app.setActiveModal("sessions");
        void app.refreshSessions();
        return;
      }
      if (key.ctrl && key.name === "k") {
        key.preventDefault?.();
        app.setActiveModal("tiers");
        return;
      }
      if (key.ctrl && key.name === "n") {
        key.preventDefault?.();
        app.startFreshSession();
        return;
      }
    }
  });

  return (
    <box
      width={dims().width}
      height={dims().height}
      flexDirection="column"
      backgroundColor={app.theme().bg}
    >
      <Switch>
        <Match when={app.route() === "home"}>
          <HomeRoute />
        </Match>
        <Match when={app.route() === "session"}>
          <SessionRoute />
        </Match>
      </Switch>

      <Dialogs />
      <Toast />
    </box>
  );
}

export function App(props: { client: OmniClient; options: CliOptions }) {
  return (
    <AppProvider client={props.client} options={props.options}>
      <OmniShell />
    </AppProvider>
  );
}
