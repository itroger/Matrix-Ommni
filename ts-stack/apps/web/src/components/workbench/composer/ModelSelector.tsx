import { CheckIcon, ChevronDownIcon } from "@matrix-agent/markdown-renderer";
import type { ModelTier } from "@matrix-agent/shared-types";
import type { CSSProperties, RefObject } from "react";
import { cn } from "../../../lib/cn.ts";
import { LockIcon } from "../../icons.tsx";
import { ModelBrandGlyph } from "./composer-utils.tsx";

export interface ModelSelectorOption {
  key: string;
  tier: ModelTier;
  modelId: string;
  title: string;
  source: "MLX" | "DeepSeek";
  ready: boolean;
}

export interface ModelSelectorProps {
  hidden?: boolean;
  pickerRef: RefObject<HTMLDivElement | null>;
  pickerAnchorRef: RefObject<HTMLButtonElement | null>;
  pickerOpen: boolean;
  pickerPos: CSSProperties | null;
  modelLocked: boolean;
  modelTier: ModelTier;
  effectiveLocalModelId: string;
  defaultCloudModelId: string;
  modelDisplay: {
    shortName: string;
    fullModel: string;
    source: "MLX" | "DeepSeek";
  };
  modelOptions: ModelSelectorOption[];
  onToggleOpen: () => void;
  onSelectModel: (tier: ModelTier, modelId: string) => void;
  onClose: () => void;
}

export function ModelSelector({
  hidden,
  pickerRef,
  pickerAnchorRef,
  pickerOpen,
  pickerPos,
  modelLocked,
  modelTier,
  effectiveLocalModelId,
  defaultCloudModelId,
  modelDisplay,
  modelOptions,
  onToggleOpen,
  onSelectModel,
  onClose,
}: ModelSelectorProps) {
  return (
    <div ref={pickerRef} hidden={hidden} className="relative">
      <button
        ref={pickerAnchorRef}
        type="button"
        disabled={modelLocked}
        onClick={() => {
          if (!modelLocked) onToggleOpen();
        }}
        className={cn(
          "inline-flex h-8 min-w-0 items-center gap-1 rounded-xl px-1.5 text-xs transition-colors sm:gap-1.5 sm:px-2.5",
          modelLocked
            ? "cursor-not-allowed text-ink-muted opacity-85"
            : "cursor-pointer text-ink-muted hover:bg-surface-hover hover:text-ink",
          pickerOpen && !modelLocked && "bg-surface-hover text-ink",
        )}
        title={
          modelLocked
            ? `当前对话已锁定模型（${modelDisplay.fullModel}），新建对话可切换`
            : `${modelDisplay.fullModel} (${modelDisplay.source})`
        }
      >
        <ModelBrandGlyph source={modelDisplay.source} modelId={modelDisplay.fullModel} />
        <span className="max-w-14 truncate font-medium text-ink min-[380px]:max-w-28 sm:max-w-none">
          {modelDisplay.shortName}
        </span>
        <span className="hidden rounded-md border border-border bg-sidebar/90 px-1.5 py-0.5 font-mono text-[10px] text-ink-dim sm:inline">
          {modelDisplay.source}
        </span>
        {modelLocked ? (
          <LockIcon className="h-3 w-3 text-ink-dim" />
        ) : (
          <ChevronDownIcon
            className={cn(
              "h-3.5 w-3.5 text-ink-dim transition-transform",
              pickerOpen && "rotate-180",
            )}
          />
        )}
      </button>

      {/* Claude-Style Floating Model Popover (fixed + viewport-clamped) */}
      {pickerOpen && !modelLocked && pickerPos && (
        <div
          style={pickerPos}
          className={cn(
            "fixed z-50 w-80 max-w-[calc(100vw-1.5rem)] overflow-y-auto overscroll-contain rounded-2xl border border-border-strong/80 bg-surface p-1.5 shadow-2xl",
          )}
        >
          <div className="px-2.5 py-1.5 text-[11px] font-medium text-ink-dim">
            选择模型与推理源
          </div>
          <div className="flex flex-col gap-0.5">
            {modelOptions.map((opt) => {
              const selected =
                opt.tier === "local"
                  ? modelTier === "local" && opt.modelId === effectiveLocalModelId
                  : modelTier === "cloud-fast" && opt.modelId === defaultCloudModelId;
              return (
                <button
                  key={opt.key}
                  type="button"
                  onClick={() => {
                    onSelectModel(opt.tier, opt.modelId);
                    onClose();
                  }}
                  className={cn(
                    "flex w-full items-center justify-between gap-2.5 rounded-xl px-2.5 py-2 text-left transition-colors cursor-pointer",
                    selected ? "bg-surface-hover" : "hover:bg-surface-active/70",
                  )}
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <ModelBrandGlyph source={opt.source} modelId={opt.modelId} />
                      <span className="truncate text-xs font-semibold text-ink">
                        {opt.title}
                      </span>
                      <span
                        className={cn(
                          "inline-flex items-center gap-1 rounded px-1.5 py-0.2 font-mono text-[10px]",
                          opt.source === "MLX"
                            ? "bg-sage/12 text-sage"
                            : "bg-amber/12 text-amber",
                        )}
                      >
                        <span
                          className={cn(
                            "h-1.5 w-1.5 rounded-full",
                            opt.ready ? "bg-current" : "bg-ink-dim",
                          )}
                        />
                        {opt.source}
                      </span>
                    </div>
                  </div>

                  <div>
                    {selected && (
                      <CheckIcon className="h-4 w-4 shrink-0 text-terracotta" />
                    )}
                  </div>
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
