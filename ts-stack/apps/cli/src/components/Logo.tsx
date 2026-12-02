import { RGBA, TextAttributes } from "@opentui/core";
import { useTerminalDimensions } from "@opentui/solid";
import { For, type JSX, Show } from "solid-js";
import { useApp } from "../state/app-context.tsx";

const LOGO = {
  left: [
    "                             ",
    "█▀▄▀█ █▀▀█ ▀▀█▀▀ █▀▀█ ▀█▀ █_█",
    "█_▀_█ █^^█ __█__ █▀▄▀ _█_ _█_",
    "▀~~~▀ ▀~~▀ __▀__ ▀~~▀ ▀▀▀ ▀~▀",
  ],
  right: [
    "                         ",
    "█▀▀█ █▀▀▀ █▀▀▀ █▀▀▄ ▀▀█▀▀",
    "█^^█ █_▀█ █^^^ █__█ __█__",
    "▀~~▀ ▀▀▀▀ ▀▀▀▀ ▀~~▀ __▀__",
  ],
};

const COMPACT_LOGO = ["     ", "█▀▄▀█", "█_▀_█", "▀~~~▀"];

function tint(bgHex: string, fgHex: string, ratio: number): RGBA {
  const bg = RGBA.fromHex(bgHex);
  const fg = RGBA.fromHex(fgHex);
  return RGBA.fromValues(
    bg.r + (fg.r - bg.r) * ratio,
    bg.g + (fg.g - bg.g) * ratio,
    bg.b + (fg.b - bg.b) * ratio,
    1,
  );
}

export function Logo() {
  const app = useApp();
  const dimensions = useTerminalDimensions();
  const t = () => app.theme();

  const renderLine = (line: string, fgHex: string, bold: boolean): JSX.Element[] => {
    const fg = RGBA.fromHex(fgHex);
    const shadow = tint(t().bg, fgHex, 0.25);
    const attrs = bold ? TextAttributes.BOLD : undefined;

    return Array.from(line).map((char) => {
      if (char === "_") {
        return (
          <text fg={fg} bg={shadow} attributes={attrs} selectable={false}>
            {" "}
          </text>
        );
      }
      if (char === "^") {
        return (
          <text fg={fg} bg={shadow} attributes={attrs} selectable={false}>
            ▀
          </text>
        );
      }
      if (char === "~") {
        return (
          <text fg={shadow} attributes={attrs} selectable={false}>
            ▀
          </text>
        );
      }
      return (
        <text fg={fg} attributes={attrs} selectable={false}>
          {char}
        </text>
      );
    });
  };

  return (
    <Show when={dimensions().height >= 12}>
      <box flexDirection="column">
        <Show
          when={dimensions().width >= 32}
          fallback={
            <For each={COMPACT_LOGO.slice(1)}>
              {(line) => (
                <box flexDirection="row">{renderLine(line, t().primary, true)}</box>
              )}
            </For>
          }
        >
          <Show
            when={dimensions().width >= 60}
            fallback={
              <>
                <For each={LOGO.left.slice(1)}>
                  {(line) => (
                    <box flexDirection="row">{renderLine(line, t().textDim, false)}</box>
                  )}
                </For>
                <For each={LOGO.right.slice(1)}>
                  {(line) => (
                    <box flexDirection="row">{renderLine(line, t().primary, true)}</box>
                  )}
                </For>
              </>
            }
          >
            <For each={LOGO.left}>
              {(line, index) => (
                <box flexDirection="row" gap={2}>
                  <box flexDirection="row">{renderLine(line, t().textDim, false)}</box>
                  <box flexDirection="row">
                    {renderLine(LOGO.right[index()] ?? "", t().primary, true)}
                  </box>
                </box>
              )}
            </For>
          </Show>
        </Show>
      </box>
    </Show>
  );
}
