"use client";

import type { InteractionMode, ModelTier } from "@matrix-agent/shared-types";
import { type KeyboardEvent, useRef, useState } from "react";
import { cn } from "../../lib/cn.ts";
import { SendIcon, StopIcon } from "../icons.tsx";

export interface ComposerProps {
  mode: InteractionMode;
  modelTier: ModelTier;
  isRunning: boolean;
  liveTps: number;
  disabled?: boolean;
  onSend: (text: string) => Promise<void>;
  onAbort: () => Promise<void>;
  onToggleMode: () => Promise<void>;
}

const MODEL_LABEL = (mode: InteractionMode, tier: ModelTier) => {
  if (tier === "cloud-reasoning" || tier === "cloud-fast") {
    return "deepseek/deepseek-v4.1-flash-1017";
  }
  return mode === "code" ? "gemma-4-26b-a4b-it-4bit" : "gemma-4-e4b-it-OptiQ-4bit";
};

export function Composer({
  mode,
  modelTier,
  isRunning,
  liveTps,
  disabled,
  onSend,
  onAbort,
  onToggleMode,
}: ComposerProps) {
  const [draft, setDraft] = useState("");
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const handleSubmit = async () => {
    const text = draft.trim();
    if (!text || disabled) return;
    setDraft("");
    if (textareaRef.current) {
      textareaRef.current.style.height = "auto";
    }
    await onSend(text);
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void handleSubmit();
      return;
    }
    if (e.key === "Tab" && draft.trim() === "") {
      e.preventDefault();
      void onToggleMode();
      return;
    }
    if (e.key === "Escape" && isRunning) {
      e.preventDefault();
      void onAbort();
    }
  };

  const accentBorder = mode === "code" ? "border-l-amber" : "border-l-terracotta";
  const modeText = mode === "code" ? "text-amber" : "text-terracotta";

  return (
    <div className="mx-auto w-full max-w-3xl px-4 pb-4 pt-2">
      {/* Claude Code Warm Elevated Composer Card */}
      <div
        className={cn(
          "rounded-xl border border-border border-l-[3px] bg-surface transition-colors focus-within:border-border-strong",
          accentBorder,
        )}
      >
        <textarea
          ref={textareaRef}
          rows={1}
          value={draft}
          disabled={disabled}
          onChange={(e) => {
            setDraft(e.target.value);
            e.target.style.height = "auto";
            e.target.style.height = `${Math.min(e.target.scrollHeight, 180)}px`;
          }}
          onKeyDown={handleKeyDown}
          placeholder={
            isRunning
              ? "Send a follow-up, or press Esc to interrupt..."
              : mode === "code"
                ? "Ask to inspect files, propose diffs, or run commands..."
                : "Ask anything, or query Apple Notes / Calendar..."
          }
          className="max-h-44 w-full resize-none bg-transparent px-4 pt-3.5 pb-2 text-sm leading-relaxed text-ink placeholder:text-ink-dim focus:outline-none"
        />

        {/* Bottom Metadata & Action Row inside Composer */}
        <div className="flex items-center justify-between px-4 pb-2.5 pt-1">
          <div className="flex items-center gap-2 font-mono text-xs">
            <button
              type="button"
              onClick={() => void onToggleMode()}
              className={cn("font-semibold hover:underline cursor-pointer", modeText)}
              title="Click or press Tab to switch Chat / Code"
            >
              {mode === "code" ? "Code" : "Chat"}
            </button>
            <span className="text-ink-dim">·</span>
            <span className="text-ink-muted">{MODEL_LABEL(mode, modelTier)}</span>
            <span className="hidden text-ink-dim sm:inline">tier:{modelTier}</span>
          </div>

          <div className="flex items-center gap-2">
            {isRunning ? (
              <button
                type="button"
                onClick={() => void onAbort()}
                className="flex h-7 items-center gap-1.5 rounded-lg bg-crimson/15 px-2.5 text-xs font-medium text-crimson transition-colors hover:bg-crimson/25 cursor-pointer"
                title="Stop generation (Esc)"
              >
                <StopIcon className="h-3 w-3" />
                <span>Stop</span>
              </button>
            ) : (
              <button
                type="button"
                disabled={!draft.trim() || disabled}
                onClick={() => void handleSubmit()}
                className="flex h-7 w-7 items-center justify-center rounded-lg bg-terracotta text-terracotta-fg transition-colors hover:bg-terracotta-hover disabled:opacity-35 cursor-pointer"
                title="Send (Enter)"
              >
                <SendIcon className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Bottom Footer Status Row (matches OpenCode V2 / Claude Code footer placement) */}
      <div className="mt-2 flex h-5 items-center justify-between px-1 font-mono text-[11px] text-ink-dim">
        <div className="flex items-center gap-2.5">
          {isRunning ? (
            <>
              <span className="flex items-center gap-1" aria-label="Generating">
                {[0, 1, 2, 3, 4].map((idx) => (
                  <span
                    key={idx}
                    style={{ animationDelay: `${idx * 120}ms` }}
                    className={cn(
                      "claude-dot inline-block h-1.5 w-1.5 rounded-[2px]",
                      mode === "code" ? "bg-amber" : "bg-terracotta",
                    )}
                  />
                ))}
              </span>
              <span className="text-ink-muted">
                <strong className="font-medium text-ink">esc</strong> interrupt
                {liveTps > 0 ? ` · ${liveTps.toFixed(1)} tok/s` : ""}
              </span>
            </>
          ) : (
            <span>Matrix Agent · Local MLX + Dual-Core Gateway</span>
          )}
        </div>

        <div className="hidden items-center gap-3 sm:flex">
          <span>
            <strong className="font-medium text-ink-muted">Tab</strong> switch mode
          </span>
          <span>
            <strong className="font-medium text-ink-muted">Enter</strong> send
          </span>
        </div>
      </div>
    </div>
  );
}
