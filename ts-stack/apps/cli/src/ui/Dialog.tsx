import { RGBA } from "@opentui/core";
import type { JSX } from "@opentui/solid";
import { useTerminalDimensions } from "@opentui/solid";
import { createMemo } from "solid-js";
import { useApp } from "../state/app-context.tsx";

const SCRIM_BG = RGBA.fromInts(0, 0, 0, 150);

export type DialogSize = "medium" | "large" | "xlarge";

export const DIALOG_INSET = 3;
export const DIALOG_LIST_INSET = DIALOG_INSET + 1;

export function dialogWidth(size: DialogSize): number {
  if (size === "xlarge") return 116;
  if (size === "large") return 88;
  return 62;
}

export interface DialogProps {
  size?: DialogSize;
  centered?: boolean;
  onClose: () => void;
  children: JSX.Element;
}

export function Dialog(props: DialogProps) {
  const app = useApp();
  const dims = useTerminalDimensions();
  const t = () => app.theme();

  const cardWidth = createMemo(() => {
    const target = dialogWidth(props.size ?? "medium");
    return Math.min(target, Math.max(40, dims().width - 2));
  });

  const topPadding = createMemo(() => {
    if (props.centered) return 0;
    const h = dims().height;
    return Math.max(2, Math.min(Math.floor(h / 4), Math.max(2, h - 22)));
  });

  let clickedInside = false;

  return (
    <box
      position="absolute"
      top={0}
      left={0}
      width={dims().width}
      height={dims().height}
      zIndex={3000}
      backgroundColor={SCRIM_BG}
      alignItems="center"
      justifyContent={props.centered ? "center" : undefined}
      paddingTop={topPadding()}
      onMouseUp={() => {
        if (clickedInside) {
          clickedInside = false;
          return;
        }
        props.onClose();
      }}
    >
      <box
        width={cardWidth()}
        maxWidth={dims().width - 2}
        backgroundColor={t().bgPanel}
        shouldFill={true}
        paddingTop={1}
        paddingBottom={1}
        flexDirection="column"
        onMouseDown={() => {
          clickedInside = true;
        }}
        onMouseUp={(e) => {
          clickedInside = false;
          e.stopPropagation();
        }}
      >
        {props.children}
      </box>
    </box>
  );
}
