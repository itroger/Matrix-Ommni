import { useKeyboard } from "@opentui/solid";
import type { ApprovalDecision, ApprovalRequest } from "@matrix-agent/shared-types";
import { createMemo, createSignal, For, Show } from "solid-js";
import { useApp } from "../state/app-context.tsx";
import { isEscapeKey } from "../ui/keys.ts";
import { Tone } from "./Tone.tsx";

const DECISIONS: Array<{
  key: ApprovalDecision;
  shortcut: string;
  label: string;
}> = [
  { key: "approve_once", shortcut: "y / enter", label: "Approve once" },
  { key: "approve_session", shortcut: "a", label: "Approve session" },
  { key: "deny", shortcut: "n / esc", label: "Deny" },
];

export function ApprovalPrompt(props: { request: ApprovalRequest; queueCount: number }) {
  const app = useApp();
  const t = () => app.theme();
  const [selectedIdx, setSelectedIdx] = createSignal(0);

  useKeyboard((key) => {
    if (app.activeModal() !== "none") return;

    if (key.name === "left" || key.name === "up") {
      setSelectedIdx((i) => (i - 1 + DECISIONS.length) % DECISIONS.length);
      return;
    }
    if (key.name === "right" || key.name === "down" || key.name === "tab") {
      setSelectedIdx((i) => (i + 1) % DECISIONS.length);
      return;
    }
    if (key.name === "return" || key.name === "kpenter") {
      const choice = DECISIONS[selectedIdx()];
      if (choice) void app.replyApproval(props.request.id, choice.key);
      return;
    }
    if (key.name === "y") {
      void app.replyApproval(props.request.id, "approve_once");
      return;
    }
    if (key.name === "a") {
      void app.replyApproval(props.request.id, "approve_session");
      return;
    }
    if (key.name === "n" || isEscapeKey(key)) {
      void app.replyApproval(props.request.id, "deny", "Denied from CLI");
    }
  });

  const diffPreview = createMemo(() => {
    const patch = props.request.payload?.unifiedDiff;
    return typeof patch === "string" && patch.trim() ? patch.trim() : "";
  });

  const commandPreview = createMemo(() => {
    const cmd = props.request.payload?.command;
    if (Array.isArray(cmd)) return `$ ${cmd.join(" ")}`;
    const fp = props.request.payload?.filePath;
    if (typeof fp === "string") return `→ ${fp}`;
    return "";
  });

  const riskColor = createMemo(() => {
    switch (props.request.riskLevel) {
      case "critical":
      case "high":
        return t().error;
      case "medium":
        return t().warning;
      default:
        return t().info;
    }
  });

  return (
    <box
      width="100%"
      flexShrink={0}
      flexDirection="column"
      border={["left"]}
      borderStyle="heavy"
      borderColor={riskColor()}
      backgroundColor={t().bgPanel}
      paddingX={2}
      paddingY={1}
      gap={1}
    >
      <box width="100%" flexDirection="row" justifyContent="space-between">
        <text fg={riskColor()} wrapMode="none">
          <b>△ Approval required [{props.request.riskLevel.toUpperCase()}]</b>
          <Tone fg={t().textMuted}>
            {" "}
            · {props.request.engine} / {props.request.toolName}
          </Tone>
        </text>
        <Show when={props.queueCount > 1}>
          <text fg={t().textDim} wrapMode="none">
            1 of {props.queueCount}
          </text>
        </Show>
      </box>

      <box flexDirection="column">
        <text fg={t().textBright} wrapMode="word">
          {props.request.summary}
        </text>
        <Show when={commandPreview().length > 0}>
          <text fg={t().secondary} wrapMode="word">
            {commandPreview()}
          </text>
        </Show>
      </box>

      <Show when={diffPreview().length > 0}>
        <box
          width="100%"
          maxHeight={8}
          border={true}
          borderStyle="single"
          borderColor={t().borderSubtle}
          overflow="hidden"
        >
          <diff
            width="100%"
            diff={diffPreview()}
            view="unified"
            syntaxStyle={app.syntaxStyle()}
            addedBg={t().diffAddedBg}
            removedBg={t().diffRemovedBg}
            addedSignColor={t().diffAddedSign}
            removedSignColor={t().diffRemovedSign}
          />
        </box>
      </Show>

      <box flexDirection="row" justifyContent="space-between" alignItems="center" width="100%">
        <box flexDirection="row" gap={2} alignItems="center">
          <For each={DECISIONS}>
            {(item, idx) => {
              const active = () => selectedIdx() === idx();
              const activeBg = () => (item.key === "deny" ? t().error : t().primary);
              return (
                <box
                  backgroundColor={active() ? activeBg() : t().bgElement}
                  paddingX={2}
                  paddingY={0}
                  onMouseUp={() => void app.replyApproval(props.request.id, item.key)}
                >
                  <text fg={active() ? t().bg : t().text} wrapMode="none">
                    <b>{item.label}</b>
                    <Tone fg={active() ? t().bg : t().textDim}> ({item.shortcut})</Tone>
                  </text>
                </box>
              );
            }}
          </For>
        </box>

        <text fg={t().textDim} wrapMode="none">
          ←/→ select · enter confirm
        </text>
      </box>
    </box>
  );
}
