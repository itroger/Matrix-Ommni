import { RGBA } from "@opentui/core";
import { onAnimationTick } from "@opentui/solid";
import { createMemo, createSignal, For, Show } from "solid-js";
import { useApp } from "../state/app-context.tsx";
import { Tone } from "./Tone.tsx";

const ACTIVE_CHAR = "■";
const INACTIVE_CHAR = "⬝";

function lerpHex(bgHex: string, fgHex: string, ratio: number): string {
  const clamped = Math.max(0, Math.min(1, ratio));
  const bg = RGBA.fromHex(bgHex);
  const fg = RGBA.fromHex(fgHex);
  const r = Math.round((bg.r + (fg.r - bg.r) * clamped) * 255);
  const g = Math.round((bg.g + (fg.g - bg.g) * clamped) * 255);
  const b = Math.round((bg.b + (fg.b - bg.b) * clamped) * 255);
  return `#${r.toString(16).padStart(2, "0")}${g.toString(16).padStart(2, "0")}${b.toString(16).padStart(2, "0")}`;
}

export interface KnightRiderSpinnerProps {
  /** Whether the scanner animation is active (zero CPU when false) */
  active?: boolean;
  /** Number of scanner cells (OpenCode default: 8) */
  width?: number;
  /** Optional status text shown next to the scanner */
  label?: string;
  /** Accent hex color (defaults to active mode color) */
  color?: string;
}

/**
 * OpenCode V2 `packages/tui` Knight Rider (KITT) scanner loading indicator:
 * - Bidirectional bouncing `■` block over `⬝` inactive dots
 * - Smooth edge-dissolving color trail (4-cell exponential decay)
 * - Asymmetric edge holds with soft breathing phase on inactive dots
 */
export function KnightRiderSpinner(props: KnightRiderSpinnerProps) {
  const app = useApp();
  const t = () => app.theme();

  const width = () => props.width ?? 8;
  const active = () => props.active ?? true;
  const accentColor = () => props.color ?? app.activeModeColor();

  const [tick, setTick] = createSignal(0);

  onAnimationTick(
    () => (active() ? 15 : undefined),
    () => {
      setTick((n) => n + 1);
    },
  );

  // Build full cycle: forward sweep (0..width+trail-1) + brief right hold + backward sweep + longer left rest
  const cells = createMemo(() => {
    const w = width();
    const trail = 4;
    const holdRight = 3;
    const holdLeft = 6;
    const sweepLen = w + trail;
    const totalCycle = sweepLen + holdRight + sweepLen + holdLeft;
    const frame = tick() % totalCycle;

    const bgHex = t().bg;
    const fgHex = accentColor();
    const dimHex = t().textDim;

    let head = -1;
    let dir: 1 | -1 = 1;
    let inRest = false;
    let restProgress = 0;

    if (frame < sweepLen) {
      // Sweeping left -> right
      head = frame;
      dir = 1;
    } else if (frame < sweepLen + holdRight) {
      inRest = true;
      restProgress = (frame - sweepLen) / Math.max(1, holdRight);
    } else if (frame < sweepLen + holdRight + sweepLen) {
      // Sweeping right -> left
      const backFrame = frame - (sweepLen + holdRight);
      head = w - 1 - backFrame;
      dir = -1;
    } else {
      inRest = true;
      restProgress = (frame - (sweepLen + holdRight + sweepLen)) / Math.max(1, holdLeft);
    }

    // Soft breathing tint on inactive dots during edge hold phases
    const breathe = inRest ? 0.35 + 0.25 * Math.sin(restProgress * Math.PI) : 0.42;
    const inactiveColor = lerpHex(bgHex, dimHex, breathe);

    const out: Array<{ char: string; fg: string }> = [];
    for (let i = 0; i < w; i++) {
      if (inRest) {
        out.push({ char: INACTIVE_CHAR, fg: inactiveColor });
        continue;
      }

      // Distance behind the moving head along travel direction
      const dist = dir === 1 ? head - i : i - head;
      if (dist >= 0 && dist < trail) {
        // Exponential trail falloff: head = 1.0, dist 1 = 0.72, dist 2 = 0.46, dist 3 = 0.24
        const intensity = Math.pow(0.68, dist);
        out.push({
          char: ACTIVE_CHAR,
          fg: lerpHex(bgHex, fgHex, intensity),
        });
      } else {
        out.push({ char: INACTIVE_CHAR, fg: inactiveColor });
      }
    }
    return out;
  });

  return (
    <box flexDirection="row" alignItems="center" gap={1}>
      <text wrapMode="none">
        <For each={cells()}>
          {(cell) => <Tone fg={cell.fg}>{cell.char}</Tone>}
        </For>
      </text>
      <Show when={Boolean(props.label)}>
        <text fg={t().textMuted} wrapMode="none">
          {props.label}
        </text>
      </Show>
    </box>
  );
}
