"use client";

import type { InteractionMode, ModelTier } from "@matrix-agent/shared-types";
import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import { cn } from "../../lib/cn.ts";
import {
  ChatIcon,
  CheckIcon,
  ChevronDownIcon,
  CpuIcon,
  GlobeIcon,
  SendIcon,
  SparkIcon,
  StopIcon,
  TerminalIcon,
} from "../icons.tsx";

export interface ComposerProps {
  variant?: "hero" | "docked";
  mode: InteractionMode;
  modelTier: ModelTier;
  cloudConfigured?: boolean;
  mlxReady?: boolean;
  isRunning: boolean;
  liveTps: number;
  disabled?: boolean;
  onSend: (text: string) => Promise<void>;
  onAbort: () => Promise<void>;
  onSwitchMode: (mode: InteractionMode) => Promise<void>;
  onSelectTier: (tier: ModelTier) => void;
}

function resolveModelDisplay(
  mode: InteractionMode,
  tier: ModelTier,
  cloudConfigured: boolean,
): { shortName: string; fullModel: string; source: "MLX" | "Vercel AI Gateway" } {
  if (
    tier === "cloud-reasoning" ||
    tier === "cloud-fast" ||
    (tier === "auto" && mode === "code" && cloudConfigured)
  ) {
    return {
      shortName: "deepseek-v4.1-flash",
      fullModel: "deepseek/deepseek-v4.1-flash-1017",
      source: "Vercel AI Gateway",
    };
  }
  if (mode === "code") {
    return {
      shortName: "Gemma 4 26B",
      fullModel: "gemma-4-26b-a4b-it-4bit",
      source: "MLX",
    };
  }
  return {
    shortName: "Gemma 4 E4B",
    fullModel: "gemma-4-e4b-it-OptiQ-4bit",
    source: "MLX",
  };
}

export function Composer({
  variant = "docked",
  mode,
  modelTier,
  cloudConfigured = false,
  mlxReady = false,
  isRunning,
  liveTps,
  disabled,
  onSend,
  onAbort,
  onSwitchMode,
  onSelectTier,
}: ComposerProps) {
  const [draft, setDraft] = useState("");
  const [pickerOpen, setPickerOpen] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const pickerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    textareaRef.current?.focus();
  }, [mode]);

  useEffect(() => {
    if (!pickerOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (pickerRef.current && !pickerRef.current.contains(e.target as Node)) {
        setPickerOpen(false);
      }
    };
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") setPickerOpen(false);
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [pickerOpen]);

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
      void onSwitchMode(mode === "chat" ? "code" : "chat");
      return;
    }
    if (e.key === "Escape" && isRunning) {
      e.preventDefault();
      void onAbort();
    }
  };

  const modelDisplay = resolveModelDisplay(mode, modelTier, cloudConfigured);
  const canSend = draft.trim().length > 0 && !disabled;

  const modelOptions: Array<{
    tier: ModelTier;
    title: string;
    modelId: string;
    source: "MLX" | "Vercel AI Gateway";
    desc: string;
    ready: boolean;
  }> = [
    {
      tier: "auto",
      title: "Auto 智能路由",
      modelId:
        mode === "code" && cloudConfigured
          ? "deepseek/deepseek-v4.1-flash-1017"
          : mode === "code"
            ? "gemma-4-26b-a4b-it-4bit"
            : "gemma-4-e4b-it-OptiQ-4bit",
      source: mode === "code" && cloudConfigured ? "Vercel AI Gateway" : "MLX",
      desc: "Chat 优先本地低延迟 · Code 自动优选最强模型",
      ready: mlxReady || cloudConfigured,
    },
    {
      tier: "local",
      title: mode === "code" ? "Gemma 4 26B A4B" : "Gemma 4 E4B OptiQ",
      modelId: mode === "code" ? "gemma-4-26b-a4b-it-4bit" : "gemma-4-e4b-it-OptiQ-4bit",
      source: "MLX",
      desc: "Apple Silicon 本地统一内存推理 · 隐私零外发",
      ready: mlxReady,
    },
    {
      tier: "cloud-fast",
      title: "DeepSeek V4.1 Flash",
      modelId: "deepseek/deepseek-v4.1-flash-1017",
      source: "Vercel AI Gateway",
      desc: cloudConfigured ? "云端高速推理已就绪" : "需在 .env 配置 AI_GATEWAY_API_KEY（当前回退 MLX）",
      ready: cloudConfigured,
    },
  ];

  return (
    <div
      className={cn(
        "mx-auto w-full",
        variant === "hero" ? "max-w-2xl" : "max-w-3xl px-4 pb-4 pt-1",
      )}
    >
      {/* Claude Code Signature Floating Rounded Composer */}
      <div
        className={cn(
          "relative rounded-2xl border border-border bg-surface transition-all duration-150",
          "shadow-[0_4px_24px_-6px_rgba(0,0,0,0.18)] dark:shadow-[0_8px_32px_-8px_rgba(0,0,0,0.45)]",
          "focus-within:border-border-strong",
        )}
      >
        <textarea
          ref={textareaRef}
          rows={variant === "hero" ? 2 : 1}
          value={draft}
          disabled={disabled}
          onChange={(e) => {
            setDraft(e.target.value);
            e.target.style.height = "auto";
            e.target.style.height = `${Math.min(e.target.scrollHeight, 200)}px`;
          }}
          onKeyDown={handleKeyDown}
          placeholder={
            isRunning
              ? "输入追问内容，或按 Esc 中断当前生成..."
              : mode === "code"
                ? "描述编码任务、审查工作区代码或执行终端命令..."
                : "有什么可以帮你的？支持本地推理、长期记忆与 macOS 工具..."
          }
          className={cn(
            "max-h-48 w-full resize-none bg-transparent px-4 pt-3.5 pb-2 text-[15px] leading-relaxed text-ink placeholder:text-ink-dim focus:outline-none",
            variant === "hero" && "min-h-[68px]",
          )}
        />

        {/* Inline Bottom Toolbar inside Composer (Claude Code Style) */}
        <div className="flex items-center justify-between gap-2 px-3 pb-2.5 pt-1">
          {/* Left: Inline Chat | Code Segmented Pill */}
          <div className="flex items-center rounded-xl border border-border/80 bg-sidebar/80 p-0.5">
            <button
              type="button"
              onClick={() => void onSwitchMode("chat")}
              className={cn(
                "inline-flex items-center gap-1.5 rounded-[9px] px-2.5 py-1 text-xs font-medium transition-all cursor-pointer",
                mode === "chat"
                  ? "bg-surface text-terracotta shadow-xs border border-border/70"
                  : "text-ink-dim hover:text-ink-muted border border-transparent",
              )}
            >
              <ChatIcon className="h-3.5 w-3.5" />
              <span>Chat</span>
            </button>
            <button
              type="button"
              onClick={() => void onSwitchMode("code")}
              className={cn(
                "inline-flex items-center gap-1.5 rounded-[9px] px-2.5 py-1 text-xs font-medium transition-all cursor-pointer",
                mode === "code"
                  ? "bg-surface text-amber shadow-xs border border-border/70"
                  : "text-ink-dim hover:text-ink-muted border border-transparent",
              )}
            >
              <TerminalIcon className="h-3.5 w-3.5" />
              <span>Code</span>
            </button>
          </div>

          {/* Right: Bespoke Model Selector Popover + Send/Stop Button */}
          <div className="flex items-center gap-2">
            <div ref={pickerRef} className="relative">
              <button
                type="button"
                onClick={() => setPickerOpen((v) => !v)}
                className={cn(
                  "inline-flex h-8 items-center gap-1.5 rounded-xl px-2.5 text-xs transition-colors cursor-pointer",
                  "text-ink-muted hover:bg-surface-hover hover:text-ink",
                  pickerOpen && "bg-surface-hover text-ink",
                )}
                title={`${modelDisplay.fullModel} (${modelDisplay.source})`}
              >
                <span className="font-medium text-ink">{modelDisplay.shortName}</span>
                <span className="rounded-md border border-border bg-sidebar/90 px-1.5 py-0.5 font-mono text-[10px] text-ink-dim">
                  {modelDisplay.source}
                </span>
                <ChevronDownIcon
                  className={cn(
                    "h-3.5 w-3.5 text-ink-dim transition-transform",
                    pickerOpen && "rotate-180",
                  )}
                />
              </button>

              {/* Claude-Style Floating Model Popover */}
              {pickerOpen && (
                <div
                  className={cn(
                    "absolute right-0 z-50 w-80 rounded-2xl border border-border-strong/80 bg-surface p-1.5 shadow-2xl",
                    variant === "hero" ? "top-full mt-2" : "bottom-full mb-2",
                  )}
                >
                  <div className="px-2.5 py-1.5 text-[11px] font-medium text-ink-dim">
                    选择模型与推理源
                  </div>
                  <div className="flex flex-col gap-0.5">
                    {modelOptions.map((opt) => {
                      const selected =
                        opt.tier === modelTier ||
                        (opt.tier === "cloud-fast" && modelTier === "cloud-reasoning");
                      return (
                        <button
                          key={opt.tier}
                          type="button"
                          onClick={() => {
                            onSelectTier(opt.tier);
                            setPickerOpen(false);
                          }}
                          className={cn(
                            "flex w-full items-start justify-between gap-2.5 rounded-xl px-2.5 py-2 text-left transition-colors cursor-pointer",
                            selected ? "bg-surface-hover" : "hover:bg-surface-hover/70",
                          )}
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5">
                              {opt.tier === "auto" ? (
                                <SparkIcon className="h-3.5 w-3.5 shrink-0 text-terracotta" />
                              ) : opt.source === "MLX" ? (
                                <CpuIcon className="h-3.5 w-3.5 shrink-0 text-sage" />
                              ) : (
                                <GlobeIcon className="h-3.5 w-3.5 shrink-0 text-amber" />
                              )}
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
                            <div className="mt-0.5 truncate font-mono text-[11px] text-ink-muted">
                              {opt.modelId}
                            </div>
                            <div className="mt-0.5 text-[11px] leading-snug text-ink-dim">
                              {opt.desc}
                            </div>
                          </div>

                          <div className="pt-0.5">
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

            {isRunning ? (
              <button
                type="button"
                onClick={() => void onAbort()}
                className="flex h-8 w-8 items-center justify-center rounded-xl bg-crimson/15 text-crimson transition-colors hover:bg-crimson/25 cursor-pointer"
                title="中断生成 (Esc)"
              >
                <StopIcon className="h-3.5 w-3.5" />
              </button>
            ) : (
              <button
                type="button"
                disabled={!canSend}
                onClick={() => void handleSubmit()}
                className={cn(
                  "flex h-8 w-8 items-center justify-center rounded-xl transition-all cursor-pointer",
                  canSend
                    ? "bg-terracotta text-terracotta-fg hover:bg-terracotta-hover shadow-xs"
                    : "bg-surface-hover text-ink-dim opacity-50 cursor-not-allowed",
                )}
                title="发送 (Enter)"
              >
                <SendIcon className="h-4 w-4" />
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Subtle Bottom Status Strip */}
      <div className="mt-2 flex h-4 items-center justify-between px-2 font-mono text-[11px] text-ink-dim">
        {isRunning ? (
          <div className="flex items-center gap-2">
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
          </div>
        ) : variant === "docked" ? (
          <span>Enter 发送 · Shift+Enter 换行 · 空输入按 Tab 切换模式</span>
        ) : (
          <span />
        )}
      </div>
    </div>
  );
}
