import { RGBA, TextAttributes } from "@opentui/core";
import { useTerminalDimensions } from "@opentui/solid";
import { For, Show } from "solid-js";
import { useApp } from "../state/app-context.tsx";

const MATRIX_LOGO = [
  "█▀▄▀█  █▀▀█  ▀▀█▀▀  █▀▀█  ▀█▀  █ █",
  "█ ▀ █  █▀▀█    █    █▀▄▀   █    █ ",
  "▀   ▀  ▀  ▀    ▀    ▀  ▀  ▀▀▀  ▀ ▀",
];

const COMPACT_LOGO = [
  "█▀▄▀█",
  "█ ▀ █",
  "▀   ▀",
];

export function Logo() {
  const app = useApp();
  const dimensions = useTerminalDimensions();
  const t = () => app.theme();

  const fg = () => RGBA.fromHex(t().primary);

  return (
    <Show when={dimensions().height >= 12}>
      <box flexDirection="column" alignItems="center">
        <Show
          when={dimensions().width >= 38}
          fallback={
            <For each={COMPACT_LOGO}>
              {(line) => (
                <text fg={fg()} attributes={TextAttributes.BOLD} selectable={false} wrapMode="none">
                  {line}
                </text>
              )}
            </For>
          }
        >
          <For each={MATRIX_LOGO}>
            {(line) => (
              <text fg={fg()} attributes={TextAttributes.BOLD} selectable={false} wrapMode="none">
                {line}
              </text>
            )}
          </For>
        </Show>
      </box>
    </Show>
  );
}
