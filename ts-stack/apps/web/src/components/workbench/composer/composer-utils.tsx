import { memo } from "react";
import { cleanMandarinText } from "../../../hooks/use-speech-recognition.ts";
import { cn } from "../../../lib/cn.ts";
import { useOmniWorkbenchStore } from "../../../state/omni-workbench-store.ts";
import {
  GlmIcon,
  GrokIcon,
  KimiIcon,
  MiniMaxIcon,
  modelBrandIcon,
  OpenAIIcon,
  OpenCodeIcon,
} from "../../icons.tsx";

const CJK_BOUNDARY = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;

export type ComposerPrimaryAction = "stop" | "mic" | "send";

/**
 * Pick the composer's primary right-hand control. While a voice session is
 * active the slot must stay on the mic/stop control even though live
 * transcript makes the composer look non-empty; otherwise the send button
 * replaces the stop control mid-recording.
 */
export function composerPrimaryAction({
  isRunning,
  listening,
  hasContent,
}: {
  isRunning: boolean;
  listening: boolean;
  hasContent: boolean;
}): ComposerPrimaryAction {
  if (isRunning) return "stop";
  if (listening || !hasContent) return "mic";
  return "send";
}

/** Merge recognized speech into the existing draft without double spacing. */
export function joinVoiceText(base: string, spoken: string): string {
  const trimmed = cleanMandarinText(spoken.trim());
  if (!trimmed) return base;
  if (!base) return trimmed;
  const noSpace =
    CJK_BOUNDARY.test(base[base.length - 1] ?? "") || CJK_BOUNDARY.test(trimmed[0] ?? "");
  return noSpace ? base + trimmed : /\s$/.test(base) ? base + trimmed : `${base} ${trimmed}`;
}

/**
 * Live tok/s readout. Subscribes the store directly so per-token `liveTps`
 * updates re-render only this tiny leaf, never the Composer itself.
 */
export const LiveTpsText = memo(function LiveTpsText() {
  const liveTps = useOmniWorkbenchStore((s) => s.liveTps);
  if (liveTps <= 0) return null;
  return <>{` · ${liveTps.toFixed(1)} tok/s`}</>;
});

/** Renders the brand glyph for a model provider with monochrome tinting where needed. */
export function ModelBrandGlyph({
  source,
  modelId,
}: {
  source: "MLX" | "DeepSeek" | "OpenCode";
  modelId: string;
}) {
  const BrandIcon = modelBrandIcon(source, modelId);
  const needsInkTint =
    BrandIcon === OpenCodeIcon ||
    BrandIcon === OpenAIIcon ||
    BrandIcon === GrokIcon ||
    BrandIcon === KimiIcon ||
    BrandIcon === MiniMaxIcon ||
    BrandIcon === GlmIcon;

  return <BrandIcon className={cn("h-3.5 w-3.5 shrink-0", needsInkTint && "text-ink")} />;
}
