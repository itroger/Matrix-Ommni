"use client";

import { CodeXml, Image as ImageIcon, Paperclip } from "lucide-react";
import { taskStatus, type ChatWorkspaceSkillSummary } from "@matrix-agent/client-sdk";
import { CheckIcon, ChevronDownIcon, ChevronIcon, XIcon } from "@matrix-agent/markdown-renderer";
import { DEFAULT_MLX_MODEL, formatModelDisplayName } from "@matrix-agent/shared-types";
import type {
  ChatAttachment,
  ModelTier,
  OpenCodeCommandInfo,
  OpenCodeFsEntry,
  OpenCodeReferenceInfo,
  OpenCodeSkillInfo,
  WorkspaceListResponse,
} from "@matrix-agent/shared-types";
import {
  type ClipboardEvent,
  type CSSProperties,
  type DragEvent,
  type KeyboardEvent,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useOmniWorkbenchStore } from "../../state/omni-workbench-store.ts";
import { cleanMandarinText } from "../../hooks/use-speech-recognition.ts";
import { useVoiceInput } from "../../hooks/use-voice-input.ts";
import { cn } from "../../lib/cn.ts";
import { localModelLabel, resolveModelDisplay } from "../../lib/models.ts";
import {
  ArrowUpIcon,
  FolderIcon,
  GlmIcon,
  GrokIcon,
  KimiIcon,
  LockIcon,
  MicIcon,
  MiniMaxIcon,
  modelBrandIcon,
  OpenAIIcon,
  OpenCodeIcon,
  PlusIcon,
  StopIcon,
} from "../icons.tsx";

export interface ComposerProps {
  variant?: "hero" | "docked";
  modelTier: ModelTier;
  localModels: Array<{ id: string; role: "primary" | "fast" }>;
  localModelId?: string;
  workspacePath?: string;
  opencodeCommands?: OpenCodeCommandInfo[];
  opencodeSkills?: OpenCodeSkillInfo[];
  opencodeReferences?: OpenCodeReferenceInfo[];
  chatSkills?: ChatWorkspaceSkillSummary[];
  modelLocked?: boolean;
  cloudConfigured?: boolean;
  cloudModel?: string;
  mlxReady?: boolean;
  isRunning: boolean;
  disabled?: boolean;
  externalDraft?: { text: string; seq: number } | null;
  onSend: (text: string, attachments?: ChatAttachment[]) => Promise<void>;
  onActivateSkill?: (skillId: string, resume?: boolean) => Promise<void>;
  onFindFiles?: (query: string) => Promise<OpenCodeFsEntry[]>;
  onAbort: () => Promise<void>;
  onSelectModel: (tier: ModelTier, modelId?: string) => void;
  onSelectWorkspace?: (path: string) => Promise<void>;
  onListWorkspaces?: (dir?: string) => Promise<WorkspaceListResponse>;
  onPickWorkspace?: () => Promise<{ path: string | null; cancelled: boolean }>;
}

/**
 * Live tok/s readout. Subscribes the store directly so per-token `liveTps`
 * updates re-render only this tiny leaf, never the Composer itself.
 */
const LiveTpsText = memo(function LiveTpsText() {
  const liveTps = useOmniWorkbenchStore((s) => s.liveTps);
  if (liveTps <= 0) return null;
  return <>{` · ${liveTps.toFixed(1)} tok/s`}</>;
});

/** Merge recognized speech into the existing draft without double spacing. */
const CJK_BOUNDARY = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;
const joinVoiceText = (base: string, spoken: string) => {
  const trimmed = cleanMandarinText(spoken.trim());
  if (!trimmed) return base;
  if (!base) return trimmed;
  // No filler space when either side of the junction is CJK (zh has no
  // inter-word spacing); keep one space between Latin/digit runs.
  const noSpace =
    CJK_BOUNDARY.test(base[base.length - 1] ?? "") ||
    CJK_BOUNDARY.test(trimmed[0] ?? "");
  return noSpace ? base + trimmed : /\s$/.test(base) ? base + trimmed : `${base} ${trimmed}`;
};

/**
 * Memoized so the per-token re-renders of ConversationStage (driven by the
 * transcript subscription) skip the composer entirely: its props only change
 * on real user-level events (mode, model tier, running state...).
 */
export const Composer = memo(function Composer({
  variant = "docked",
  modelTier,
  localModels,
  localModelId,
  workspacePath = "",
  opencodeCommands = [],
  opencodeSkills = [],
  opencodeReferences = [],
  chatSkills = [],
  modelLocked = false,
  cloudConfigured = false,
  cloudModel,
  mlxReady = false,
  isRunning,
  disabled,
  externalDraft,
  onSend,
  onActivateSkill,
  onFindFiles,
  onAbort,
  onSelectModel,
  onSelectWorkspace,
  onListWorkspaces,
  onPickWorkspace,
}: ComposerProps) {
  const [draft, setDraft] = useState("");
  const [attachments, setAttachments] = useState<ChatAttachment[]>([]);
  const [attachmentError, setAttachmentError] = useState<string | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const turnMode = useOmniWorkbenchStore((s) => s.turnMode);
  const phase = useOmniWorkbenchStore(taskStatus);
  const [wsOpen, setWsOpen] = useState(false);
  useEffect(() => {
    if (turnMode !== "code") setWsOpen(false);
  }, [turnMode]);
  const [wsData, setWsData] = useState<WorkspaceListResponse | null>(null);
  const [wsLoading, setWsLoading] = useState(false);
  const [wsManualInput, setWsManualInput] = useState("");
  const [dragActive, setDragActive] = useState(false);
  const [acIndex, setAcIndex] = useState(0);
  const [acDismissedFor, setAcDismissedFor] = useState<string | null>(null);
  const [atFiles, setAtFiles] = useState<OpenCodeFsEntry[]>([]);
  const [selectedChatSkill, setSelectedChatSkill] = useState<ChatWorkspaceSkillSummary | null>(null);
  const [selectedCodeTags, setSelectedCodeTags] = useState<
    Array<{
      kind: "command" | "skill" | "file" | "ref";
      key: string;
      label: string;
      badge: string;
      description?: string;
      id?: string;
      name?: string;
      insert?: string;
    }>
  >([]);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const pickerRef = useRef<HTMLDivElement | null>(null);
  const pickerAnchorRef = useRef<HTMLButtonElement | null>(null);
  const [pickerPos, setPickerPos] = useState<CSSProperties | null>(null);
  const wsPickerRef = useRef<HTMLDivElement | null>(null);

  // --- Voice input (click-to-toggle, zh-CN) ---
  // Engine auto-picked: Chrome uses the native Web Speech API; Safari /
  // Firefox fall back to on-device Whisper (Transformers.js) — offline
  // after the first model download, which streams progress into the
  // mic button. While listening the textarea renders `voicePreview` =
  // base draft + live transcript; on finish the merged text commits.
  const voiceBaseRef = useRef("");
  const discardVoiceFinishRef = useRef(false);
  const [voicePreview, setVoicePreview] = useState<string | null>(null);
  const handleVoiceUpdate = useCallback((committed: string, interim: string) => {
    if (discardVoiceFinishRef.current) return;
    setVoicePreview(joinVoiceText(voiceBaseRef.current, `${committed}${interim}`));
  }, []);
  const handleVoiceFinish = useCallback((committed: string) => {
    if (discardVoiceFinishRef.current) {
      discardVoiceFinishRef.current = false;
      voiceBaseRef.current = "";
      setVoicePreview(null);
      return;
    }
    const merged = joinVoiceText(voiceBaseRef.current, committed);
    voiceBaseRef.current = "";
    setVoicePreview(null);
    setDraft(merged);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      autoResize(el, 260);
      el.setSelectionRange(merged.length, merged.length);
    });
  }, []);
  const voice = useVoiceInput({
    lang: "zh-CN",
    onUpdate: handleVoiceUpdate,
    onFinish: handleVoiceFinish,
  });
  const toggleVoice = () => {
    if (disabled) return;
    if (voice.listening) {
      voice.stop();
      return;
    }
    discardVoiceFinishRef.current = false;
    voiceBaseRef.current = draft;
    setVoicePreview(draft);
    voice.start();
  };

  useEffect(() => {
    if (modelLocked && pickerOpen) setPickerOpen(false);
  }, [modelLocked, pickerOpen]);

  // Viewport-aware placement for the model popover: render it `fixed` and
  // clamp its height to the space actually available around the anchor, so a
  // long model list never spills past the viewport and creates page scrollbars.
  useLayoutEffect(() => {
    if (!pickerOpen || modelLocked) return;
    const GAP = 8;
    const MIN_USABLE = 180;
    const compute = () => {
      const anchor = pickerAnchorRef.current;
      if (!anchor) return;
      const rect = anchor.getBoundingClientRect();
      const availBelow = window.innerHeight - rect.bottom - GAP;
      const availAbove = rect.top - GAP;
      // Keep the original side preference (hero opens below, docked opens
      // above) but flip when that side cannot fit a usable list.
      let below: boolean;
      if (variant === "hero") below = availBelow >= MIN_USABLE || availBelow >= availAbove;
      else below = availAbove < MIN_USABLE && availBelow > availAbove;
      const avail = below ? availBelow : availAbove;
      const maxHeight = Math.max(
        Math.min(avail, Math.round(window.innerHeight * 0.4)),
        MIN_USABLE,
      );
      setPickerPos({
        right: Math.max(window.innerWidth - rect.right, GAP),
        ...(below
          ? { top: rect.bottom + GAP, bottom: "auto" }
          : { bottom: window.innerHeight - rect.top + GAP, top: "auto" }),
        maxHeight,
      });
    };
    compute();
    window.addEventListener("resize", compute);
    window.addEventListener("scroll", compute, true);
    return () => {
      window.removeEventListener("resize", compute);
      window.removeEventListener("scroll", compute, true);
    };
  }, [pickerOpen, modelLocked, variant]);

  useEffect(() => {
    if (!wsOpen) return;
    const onMouseDown = (e: MouseEvent) => {
      if (wsPickerRef.current && !wsPickerRef.current.contains(e.target as Node)) {
        setWsOpen(false);
      }
    };
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") setWsOpen(false);
    };
    document.addEventListener("mousedown", onMouseDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [wsOpen]);

  const loadWorkspaceDir = async (dir?: string) => {
    if (!onListWorkspaces) return;
    setWsLoading(true);
    try {
      const res = await onListWorkspaces(dir);
      setWsData(res);
      setWsManualInput(workspacePath || res.defaultWorkspace || res.currentDir);
    } catch {
      // Ignore transient errors
    } finally {
      setWsLoading(false);
    }
  };

  const toggleWorkspacePicker = () => {
    const next = !wsOpen;
    setWsOpen(next);
    if (next) {
      setPickerOpen(false);
      const parentOfSelected = workspacePath
        ? workspacePath.split("/").slice(0, -1).join("/") || "/"
        : undefined;
      void loadWorkspaceDir(parentOfSelected);
    }
  };

  const handleSelectWorkspacePath = async (targetPath: string) => {
    if (!onSelectWorkspace) return;
    await onSelectWorkspace(targetPath);
    setWsOpen(false);
  };

  const handleNativeFolderPick = async () => {
    if (!onPickWorkspace || !onSelectWorkspace) return;
    setWsOpen(false);
    try {
      const res = await onPickWorkspace();
      if (res.path && !res.cancelled) {
        await onSelectWorkspace(res.path);
      }
    } catch {
      // Handled gracefully
    }
  };

  const workspaceFolderName = workspacePath
    ? workspacePath.split("/").filter(Boolean).pop() ?? workspacePath
    : "选择项目目录";

  useEffect(() => {
    if (!externalDraft) return;
    setDraft(externalDraft.text);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      el.style.height = "auto";
      el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
      el.setSelectionRange(externalDraft.text.length, externalDraft.text.length);
    });
  }, [externalDraft]);

  useEffect(() => {
    textareaRef.current?.focus();
  }, []);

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
    const rawText = (voice.listening && voicePreview !== null ? voicePreview : draft).trim();
    const activeSkill = selectedChatSkill;
    const activeCodeTags = selectedCodeTags;
    if ((!rawText && !activeSkill && activeCodeTags.length === 0 && attachments.length === 0) || disabled) {
      return;
    }
    if (voice.listening) {
      discardVoiceFinishRef.current = true;
      voice.stop();
      voiceBaseRef.current = "";
      setVoicePreview(null);
    }
    const outgoing = attachments;
    setDraft("");
    setSelectedChatSkill(null);
    setSelectedCodeTags([]);
    setAttachments([]);
    setAttachmentError(null);
    if (textareaRef.current) {
      textareaRef.current.style.height = "auto";
    }
    if (activeCodeTags.length > 0) {
      const commandTag = activeCodeTags.find((tag) => tag.kind === "command" && tag.name);
      const skillTags = activeCodeTags.filter((tag) => tag.kind === "skill" && tag.id);
      const mentionPrefix = activeCodeTags
        .filter((tag) => (tag.kind === "file" || tag.kind === "ref") && tag.insert)
        .map((tag) => tag.insert!)
        .join(" ");
      for (const skillTag of skillTags) {
        await onActivateSkill?.(skillTag.id!, false);
      }
      const commandPrefix = commandTag?.name ? `/${commandTag.name}` : "";
      const combinedText = [commandPrefix, mentionPrefix, rawText].filter(Boolean).join(" ").trim();
      if (combinedText || outgoing.length > 0) {
        await onSend(combinedText || "请查看附件。", outgoing.length > 0 ? outgoing : undefined);
      }
      return;
    }
    const finalText = activeSkill
      ? rawText
        ? `/skill ${activeSkill.name} ${rawText}`
        : `/skill ${activeSkill.name}`
      : rawText || "请查看附件。";
    await onSend(finalText, outgoing.length > 0 ? outgoing : undefined);
  };

  const readFileAsAttachment = (file: File): Promise<ChatAttachment> =>
    new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(reader.error ?? new Error("读取附件失败"));
      reader.onload = () => {
        const result = typeof reader.result === "string" ? reader.result : "";
        const comma = result.indexOf(",");
        if (comma === -1) {
          reject(new Error("附件编码失败"));
          return;
        }
        resolve({
          name: file.name,
          mime: file.type || "application/octet-stream",
          data: result.slice(comma + 1),
          size: file.size,
        });
      };
      reader.readAsDataURL(file);
    });

  const handleFiles = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    setAttachmentError(null);
    const existingSize = attachments.reduce((sum, item) => sum + (item.size ?? 0), 0);
    let total = existingSize;
    const next: ChatAttachment[] = [];
    for (const file of Array.from(files)) {
      if (attachments.length + next.length >= 10) {
        setAttachmentError("最多附加 10 个文件");
        break;
      }
      if (file.size > 10 * 1024 * 1024) {
        setAttachmentError(`${file.name} 超过 10MB`);
        continue;
      }
      total += file.size;
      if (total > 25 * 1024 * 1024) {
        setAttachmentError("附件总大小不能超过 25MB");
        break;
      }
      try {
        next.push(await readFileAsAttachment(file));
      } catch (err) {
        setAttachmentError(err instanceof Error ? err.message : "读取附件失败");
      }
    }
    if (next.length > 0) {
      setAttachments((prev) => [...prev, ...next].slice(0, 10));
    }
    if (fileInputRef.current) fileInputRef.current.value = "";
  };

  const removeAttachment = (index: number) => {
    setAttachments((prev) => prev.filter((_, i) => i !== index));
  };

  const formatSize = (bytes = 0) =>
    bytes >= 1024 * 1024
      ? `${(bytes / 1024 / 1024).toFixed(1)} MB`
      : `${Math.max(1, Math.round(bytes / 1024))} KB`;

  const attachmentBar =
    attachments.length > 0 || attachmentError || voice.error ? (
      <div className="flex flex-wrap items-center gap-2 px-3 pt-3">
        {attachments.map((attachment, index) => {
          const isImage =
            attachment.mime.startsWith("image/") &&
            !attachment.mime.toLowerCase().includes("svg");
          return (
            <div
              key={`${attachment.name}-${index}`}
              className="group/att relative flex h-12 min-w-0 max-w-full items-center gap-2 rounded-xl border border-border bg-sidebar/70 pr-3 pl-1 text-ink-muted sm:max-w-[220px]"
              title={attachment.name}
            >
              {isImage ? (
                <img
                  src={`data:${attachment.mime};base64,${attachment.data}`}
                  alt={attachment.name}
                  className="h-10 w-10 shrink-0 rounded-lg object-cover"
                />
              ) : (
                <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-surface font-mono text-[9px] font-semibold uppercase text-ink-dim">
                  {attachment.name.split(".").pop()?.slice(0, 4) || "file"}
                </span>
              )}
              <span className="min-w-0">
                <span className="block truncate text-xs text-ink">{attachment.name}</span>
                <span className="block font-mono text-[10px] text-ink-dim">
                  {formatSize(attachment.size)}
                </span>
              </span>
              <button
                type="button"
                onClick={() => removeAttachment(index)}
                className="absolute -top-1.5 -right-1.5 flex h-5 w-5 items-center justify-center rounded-full border border-border bg-surface text-ink-dim opacity-100 shadow-sm transition-opacity md:opacity-0 md:group-hover/att:opacity-100 focus:opacity-100 hover:text-crimson cursor-pointer"
                aria-label={`移除附件 ${attachment.name}`}
              >
                <XIcon className="h-3 w-3" />
              </button>
            </div>
          );
        })}
        {attachmentError && (
          <span className="text-[11px] text-crimson">{attachmentError}</span>
        )}
        {voice.error && <span className="text-[11px] text-crimson">{voice.error}</span>}
      </div>
    ) : null;

  const dropHandlers = {
    onDragOver: (e: DragEvent<HTMLDivElement>) => {
      if (disabled || !e.dataTransfer.types.includes("Files")) return;
      e.preventDefault();
      setDragActive(true);
    },
    onDragLeave: (e: DragEvent<HTMLDivElement>) => {
      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragActive(false);
    },
    onDrop: (e: DragEvent<HTMLDivElement>) => {
      if (disabled || e.dataTransfer.files.length === 0) return;
      e.preventDefault();
      setDragActive(false);
      void handleFiles(e.dataTransfer.files);
    },
  };

  const handlePaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    if (disabled || e.clipboardData.files.length === 0) return;
    e.preventDefault();
    void handleFiles(e.clipboardData.files);
  };

  const autoResize = (el: HTMLTextAreaElement, max: number) => {
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, max)}px`;
  };

  const dropOverlay = dragActive ? (
    <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center rounded-2xl border-2 border-dashed border-terracotta/60 bg-surface/85 text-sm font-medium text-terracotta">
      松开以添加附件
    </div>
  ) : null;

  const setTurnMode = useOmniWorkbenchStore((s) => s.setTurnMode);
  const [toolsOpen, setToolsOpen] = useState(false);
  const toolsRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!toolsOpen) return;
    const dismiss = (event: PointerEvent) => {
      if (!toolsRef.current?.contains(event.target as Node)) setToolsOpen(false);
    };
    const escape = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") setToolsOpen(false);
    };
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("keydown", escape);
    };
  }, [toolsOpen]);
  const options = [
    { id: "code", label: "编程", Icon: CodeXml },
    { id: "image", label: "图片", Icon: ImageIcon },
  ] as const;
  const selected = options.find(({ id }) => id === turnMode);
  const row = "flex w-full cursor-pointer items-center gap-3 rounded-xl px-3 py-2.5 text-sm hover:bg-surface-hover focus-visible:bg-surface-hover";
  const attachmentButton = (
    <div ref={toolsRef} className="relative flex shrink-0 items-center gap-1">
      <input ref={fileInputRef} type="file" multiple className="hidden"
        onChange={(e) => void handleFiles(e.target.files)} />
      <button type="button" disabled={disabled} aria-expanded={toolsOpen}
        aria-label="添加附件或选择模式" title="添加附件或选择模式"
        onClick={() => { setWsOpen(false); setToolsOpen(!toolsOpen); }}
        className={cn("flex size-8 cursor-pointer items-center justify-center rounded-full hover:bg-surface-hover disabled:opacity-40",
          toolsOpen && "bg-surface-active")}>
        {toolsOpen ? <XIcon className="size-4" /> : <PlusIcon className="size-4" />}
      </button>
      {toolsOpen && (
        <div className="absolute bottom-full left-0 z-50 mb-2 w-52 rounded-2xl border border-border/60 bg-sidebar p-2 text-ink shadow-xl">
          <button type="button" className={row} onClick={() => {
            setToolsOpen(false);
            fileInputRef.current?.click();
          }}>
            <Paperclip size={17} />上传文件
          </button>
          <hr className="my-1.5 border-border" />
          {options.map(({ id, label, Icon }) => (
            <button key={id} type="button" className={row} aria-pressed={turnMode === id}
              onClick={() => {
                setTurnMode(turnMode === id ? "chat" : id);
                setToolsOpen(false);
                textareaRef.current?.focus();
              }}>
              <Icon size={17} />{label}
              {turnMode === id && <CheckIcon className="ml-auto size-4" />}
            </button>
          ))}
        </div>
      )}
      {selected && (
        <button type="button" onClick={() => setTurnMode("chat")} title="返回聊天"
          aria-label={`取消${selected.label}模式，返回聊天`}
          className="flex h-8 cursor-pointer items-center gap-1.5 rounded-full bg-surface-active px-2.5 text-xs text-ink hover:bg-surface-hover">
          <selected.Icon size={15} />{selected.label}<XIcon className="size-3" />
        </button>
      )}
    </div>
  );


  const micTitle = voice.listening
    ? "停止语音输入 (Esc)"
    : voice.engine === "whisper"
      ? "语音输入 · 端侧 Whisper 离线识别 · 中文"
      : "语音输入 · 中文";
  const micButton = voice.engine !== "unsupported" ? (
    <button
      type="button"
      onClick={toggleVoice}
      disabled={disabled}
      title={micTitle}
      aria-label={voice.listening ? "停止语音输入" : "开始语音输入"}
      className={cn(
        "relative inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-xl transition-colors",
        disabled ? "cursor-not-allowed opacity-40" : "cursor-pointer",
        voice.listening
          ? "bg-crimson/15 text-crimson"
          : "text-ink-dim hover:bg-surface-hover hover:text-ink",
      )}
    >
      <MicIcon className="h-3.5 w-3.5" />
      {voice.loading && (
        <span className="absolute inset-0 flex items-center justify-center rounded-xl bg-surface/85 font-mono text-[9px] font-semibold text-ink-dim">
          {`${Math.min(99, Math.round(voice.progress * 100))}%`}
        </span>
      )}
      {voice.listening && (
        <span className="animate-pulse absolute -top-0.5 -right-0.5 h-2 w-2 rounded-full bg-crimson" />
      )}
    </button>
  ) : null;

  // --- `/` (Code: commands + skills; Chat: /skill workspace skills) and `@` (Code: files + references) autocomplete ---
  const slashQuery = useMemo(() => {
    if (acDismissedFor === draft) return null;
    const skillCmdMatch = draft.match(/^\/skill(?:\s+([^\s]*))?$/i);
    if (skillCmdMatch) {
      return (skillCmdMatch[1] ?? "").toLowerCase();
    }
    const bareMatch = draft.match(/^\/([^\s]*)$/);
    return bareMatch ? bareMatch[1]!.toLowerCase() : null;
  }, [draft, acDismissedFor]);

  const atQuery = useMemo(() => {
    if (acDismissedFor === draft) return null;
    const m = draft.match(/(?:^|\s)@([^\s]*)$/);
    return m ? m[1]! : null;
  }, [draft, acDismissedFor]);

  useEffect(() => {
    if (atQuery === null || !onFindFiles) {
      setAtFiles([]);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      void onFindFiles(atQuery).then((entries) => {
        if (!cancelled) setAtFiles(entries.slice(0, 8));
      });
    }, 100);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [atQuery, onFindFiles]);

  type AutocompleteItem =
    | { kind: "command"; key: string; label: string; badge: string; description?: string; name: string }
    | { kind: "skill"; key: string; label: string; badge: string; description?: string; id: string }
    | { kind: "chat-skill"; key: string; label: string; badge: string; description?: string; skill: ChatWorkspaceSkillSummary }
    | { kind: "ref"; key: string; label: string; badge: string; description?: string; insert: string }
    | { kind: "file"; key: string; label: string; badge: string; description?: string; insert: string };

  const acItems = useMemo<AutocompleteItem[]>(() => {
    if (slashQuery !== null) {
        const showAll = !slashQuery || "skill".startsWith(slashQuery);
        const chatItems = chatSkills
          .filter(
            (s) =>
              showAll ||
              s.name.toLowerCase().includes(slashQuery) ||
              s.description.toLowerCase().includes(slashQuery),
          )
          .slice(0, 10)
          .map((s) => ({
            kind: "chat-skill" as const,
            key: `chat-skill:${s.name}`,
            label: `/skill ${s.name}`,
            badge: s.source === "workspace" ? "workspace" : "skill",
            description: s.description,
            skill: s,
          }));
      const isSkillPrefix = /^\/skill(?:\s|$)/i.test(draft);
      const showAllSkills = isSkillPrefix ? !slashQuery : !slashQuery || "skill".startsWith(slashQuery);
      const cmdItems: AutocompleteItem[] = isSkillPrefix
        ? []
        : opencodeCommands
            .filter((c) => !slashQuery || c.name.toLowerCase().includes(slashQuery))
            .slice(0, 8)
            .map((c) => ({
              kind: "command",
              key: `cmd:${c.name}`,
              label: `/${c.name}`,
              badge: "command",
              description: c.description,
              name: c.name,
            }));
      const skillItems: AutocompleteItem[] = opencodeSkills
        .filter(
          (s) =>
            showAllSkills ||
            s.name.toLowerCase().includes(slashQuery) ||
            s.id.toLowerCase().includes(slashQuery),
        )
        .slice(0, 6)
        .map((s) => ({
          kind: "skill",
          key: `skill:${s.id}`,
          label: s.name,
          badge: "skill",
          description: s.description,
          id: s.id,
        }));
      return [...cmdItems, ...chatItems, ...skillItems];
    }
    if (atQuery !== null) {
      const lower = atQuery.toLowerCase();
      const refItems: AutocompleteItem[] = opencodeReferences
        .filter((r) => !r.hidden && (!lower || r.name.toLowerCase().includes(lower)))
        .slice(0, 4)
        .map((r) => ({
          kind: "ref",
          key: `ref:${r.name}`,
          label: `@${r.name}`,
          badge: "ref",
          description: r.description || r.path,
          insert: `@${r.name}`,
        }));
      const fileItems: AutocompleteItem[] = atFiles.map((f) => ({
        kind: "file",
        key: `file:${f.path}`,
        label: `@${f.path}`,
        badge: f.type,
        insert: `@${f.path}`,
      }));
      return [...refItems, ...fileItems].slice(0, 10);
    }
    return [];
  }, [draft, slashQuery, atQuery, opencodeCommands, opencodeSkills, opencodeReferences, chatSkills, atFiles]);

  useEffect(() => {
    setAcDismissedFor(null);
    setAcIndex(0);
  }, []);

  useEffect(() => {
    if (acIndex >= acItems.length) {
      setAcIndex(Math.max(0, acItems.length - 1));
    }
  }, [acIndex, acItems.length]);

  const applyAutocompleteItem = useCallback(
    (item: AutocompleteItem) => {
      if (item.kind === "command") {
        setSelectedCodeTags((prev) => [
          {
            kind: "command",
            key: item.key,
            label: item.label,
            badge: item.badge,
            description: item.description,
            name: item.name,
          },
          ...prev.filter((t) => t.kind !== "command"),
        ]);
        setDraft("");
        setAcDismissedFor(null);
        textareaRef.current?.focus();
      } else if (item.kind === "chat-skill") {
        setSelectedChatSkill(item.skill);
        setDraft("");
        setAcDismissedFor(null);
        textareaRef.current?.focus();
      } else if (item.kind === "skill") {
        setSelectedCodeTags((prev) =>
          prev.some((t) => t.key === item.key)
            ? prev
            : [
                ...prev,
                {
                  kind: "skill",
                  key: item.key,
                  label: item.label,
                  badge: item.badge,
                  description: item.description,
                  id: item.id,
                },
              ],
        );
        setDraft("");
        setAcDismissedFor(null);
        textareaRef.current?.focus();
      } else {
        setSelectedCodeTags((prev) =>
          prev.some((t) => t.key === item.key)
            ? prev
            : [
                ...prev,
                {
                  kind: item.kind,
                  key: item.key,
                  label: item.label,
                  badge: item.badge,
                  description: item.description,
                  insert: item.insert,
                },
              ],
        );
        const next = draft.replace(/(^|\s)@([^\s]*)$/, "$1");
        setDraft(next);
        setAcDismissedFor(null);
        textareaRef.current?.focus();
      }
    },
    [draft],
  );

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (acItems.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setAcIndex((i) => (i + 1) % acItems.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setAcIndex((i) => (i - 1 + acItems.length) % acItems.length);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setAcDismissedFor(draft);
        return;
      }
      if ((e.key === "Enter" || e.key === "Tab") && !e.shiftKey && !e.nativeEvent.isComposing) {
        e.preventDefault();
        const selected = acItems[acIndex];
        if (selected) applyAutocompleteItem(selected);
        return;
      }
    }
    if (e.key === "Backspace" && !e.nativeEvent.isComposing) {
      const el = e.currentTarget;
      if (el.selectionStart === 0 && el.selectionEnd === 0) {
        if (selectedChatSkill) {
          e.preventDefault();
          setSelectedChatSkill(null);
          return;
        }
        if (selectedCodeTags.length > 0) {
          e.preventDefault();
          setSelectedCodeTags((prev) => prev.slice(0, -1));
          return;
        }
      }
    }
    if (e.key === "Escape" && voice.listening) {
      e.preventDefault();
      voice.stop();
      return;
    }
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void handleSubmit();
      return;
    }
    if (e.key === "Escape" && isRunning) {
      e.preventDefault();
      void onAbort();
    }
  };

  const fallbackLocalModels: Array<{ id: string; role: "primary" | "fast" }> = [
    { id: DEFAULT_MLX_MODEL, role: "primary" },
  ];
  const availableLocalModels = localModels.length > 0 ? localModels : fallbackLocalModels;
  const effectiveLocalModelId = localModelId ?? availableLocalModels[0]!.id;
  const cloudSourceLabel = "DeepSeek";
  const cloudFallbackModel = "deepseek-flash";
  const modelDisplay = resolveModelDisplay(
    modelTier,
    cloudModel,
    effectiveLocalModelId,
  );
  const hasContent =
    (voicePreview ?? draft).trim().length > 0 ||
    attachments.length > 0 ||
    selectedChatSkill !== null ||
    selectedCodeTags.length > 0;

  // Cloud tier always runs the provider-configured default model
  // (DeepSeek DEEPSEEK_MODEL).
  const defaultCloudModelId = cloudModel?.trim() || cloudFallbackModel;

  const cloudOptions: Array<{
    key: string;
    tier: ModelTier;
    title: string;
    modelId: string;
    source: "DeepSeek";
    desc: string;
    ready: boolean;
  }> = [
    {
      key: "cloud-fast",
      tier: "cloud-fast" as const,
      title: formatModelDisplayName(defaultCloudModelId),
      modelId: defaultCloudModelId,
      source: cloudSourceLabel,
      desc: cloudConfigured
        ? `${cloudSourceLabel} 官方直连已就绪`
        : `需在 .env 配置 DEEPSEEK_API_KEY（当前回退 MLX）`,
      ready: cloudConfigured,
    },
  ];

  const modelOptions: Array<{
    key: string;
    tier: ModelTier;
    title: string;
    modelId: string;
    source: "MLX" | "DeepSeek";
    desc: string;
    ready: boolean;
  }> = [
    ...availableLocalModels.map((model) => ({
      key: model.id,
      tier: "local" as const,
      title: localModelLabel(model.id),
      modelId: model.id,
      source: "MLX" as const,
      desc:
        model.role === "primary"
          ? "本地大模型 · 推理更慢、占用更多统一内存"
          : "Apple Silicon 本地统一内存推理 · 隐私零外发",
      ready: mlxReady,
    })),
    ...cloudOptions,
  ];

  const rightControls = (
    <div className="flex min-w-0 shrink-0 items-center gap-1 sm:gap-1.5">
      {/* Right-Aligned Bespoke Model Selector Popover */}
      <div ref={pickerRef} hidden={turnMode === "image"} className="relative">
        <button
          ref={pickerAnchorRef}
          type="button"
          disabled={modelLocked}
          onClick={() => {
            if (!modelLocked) setPickerOpen((v) => !v);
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
          {(() => {
            const BrandIcon = modelBrandIcon(modelDisplay.source, modelDisplay.fullModel);
            return (
              <BrandIcon
                className={cn(
                  "h-3.5 w-3.5 shrink-0",
                  (BrandIcon === OpenCodeIcon ||
                    BrandIcon === OpenAIIcon ||
                    BrandIcon === GrokIcon ||
                    BrandIcon === KimiIcon ||
                    BrandIcon === MiniMaxIcon ||
                    BrandIcon === GlmIcon) &&
                    "text-ink",
                )}
              />
            );
          })()}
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
                    : modelTier === "cloud-fast" &&
                      opt.modelId === defaultCloudModelId;
                return (
                  <button
                    key={opt.key}
                    type="button"
                    onClick={() => {
                      onSelectModel(opt.tier, opt.modelId);
                      setPickerOpen(false);
                    }}
                    className={cn(
                      "flex w-full items-center justify-between gap-2.5 rounded-xl px-2.5 py-2 text-left transition-colors cursor-pointer",
                      selected ? "bg-surface-hover" : "hover:bg-surface-active/70",
                    )}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        {(() => {
                          const BrandIcon = modelBrandIcon(opt.source, opt.modelId);
                          return (
                            <BrandIcon
                              className={cn(
                                "h-3.5 w-3.5 shrink-0",
                                (BrandIcon === OpenCodeIcon ||
                                  BrandIcon === OpenAIIcon ||
                                  BrandIcon === GrokIcon ||
                                  BrandIcon === KimiIcon ||
                                  BrandIcon === MiniMaxIcon ||
                                  BrandIcon === GlmIcon) &&
                                  "text-ink",
                              )}
                            />
                          );
                        })()}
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

      {isRunning ? (
        <button
          type="button"
          onClick={() => void onAbort()}
          className="flex h-8 w-8 items-center justify-center rounded-xl bg-crimson/15 text-crimson transition-colors hover:bg-crimson/25 cursor-pointer"
          title="中断生成 (Esc)"
        >
          <StopIcon className="h-3.5 w-3.5" />
        </button>
      ) : hasContent ? (
        <button
          type="button"
          disabled={disabled}
          onClick={() => void handleSubmit()}
          className="flex h-8 w-8 items-center justify-center rounded-xl bg-terracotta text-terracotta-fg shadow-xs transition-colors hover:bg-terracotta-hover cursor-pointer disabled:cursor-not-allowed disabled:opacity-50"
          title="发送 (Enter)"
        >
          <ArrowUpIcon className="h-4 w-4" />
        </button>
      ) : micButton}
    </div>
  );

  const autocompletePopover =
    acItems.length > 0 ? (
      <div
        role="listbox"
        aria-label={"技能与文件补全"}
        className="absolute right-2 bottom-full left-2 z-40 mb-1.5 max-h-64 overflow-y-auto rounded-xl border border-border bg-surface p-1 shadow-lg"
      >
        {acItems.map((item, idx) => {
          const active = idx === acIndex;
          return (
            <button
              key={item.key}
              type="button"
              role="option"
              aria-selected={active}
              onMouseEnter={() => setAcIndex(idx)}
              onMouseDown={(e) => {
                e.preventDefault();
                applyAutocompleteItem(item);
              }}
              className={cn(
                "flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors cursor-pointer",
                active ? "bg-surface-hover text-ink" : "text-ink-dim hover:bg-surface-hover/60",
              )}
            >
              <div className="flex min-w-0 items-center gap-2">
                <span className="shrink-0 font-mono font-medium text-ink">{item.label}</span>
                {item.description && (
                  <span className="truncate text-[11px] text-ink-dim">{item.description}</span>
                )}
              </div>
              <span className="shrink-0 rounded bg-sidebar px-1.5 py-0.5 font-mono text-[10px] text-amber">
                {item.badge}
              </span>
            </button>
          );
        })}
      </div>
    ) : null;

  const selectedSkillTagBar =
    selectedChatSkill ? (
      <div className="flex flex-wrap items-center gap-1.5 px-3.5 pt-3 pb-0.5 sm:px-4">
        <span
          title={selectedChatSkill.description || selectedChatSkill.name}
          className="inline-flex max-w-full items-center gap-1.5 rounded-lg border border-terracotta/30 bg-terracotta/10 py-0.5 pr-1.5 pl-2 text-xs font-medium text-terracotta"
        >
          <span className="truncate font-mono">{selectedChatSkill.name}</span>
          <span className="shrink-0 rounded bg-terracotta/15 px-1 py-0.25 font-mono text-[10px] opacity-80">
            {selectedChatSkill.source === "workspace" ? "workspace" : "skill"}
          </span>
          <button
            type="button"
            onClick={() => {
              setSelectedChatSkill(null);
              textareaRef.current?.focus();
            }}
            aria-label={`移除 Skill ${selectedChatSkill.name}`}
            className="ml-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-terracotta/75 transition-colors hover:bg-terracotta/20 hover:text-terracotta cursor-pointer"
          >
            <XIcon className="h-2.5 w-2.5" />
          </button>
        </span>
      </div>
    ) : null;

  const selectedCodeTagBar =
    selectedCodeTags.length > 0 ? (
      <div className="flex flex-wrap items-center gap-1.5 px-3.5 pt-3 pb-0.5 sm:px-4">
        {selectedCodeTags.map((tag) => (
          <span
            key={tag.key}
            title={tag.description || tag.label}
            className="inline-flex max-w-full items-center gap-1.5 rounded-lg border border-amber/35 bg-amber/10 py-0.5 pr-1.5 pl-2 text-xs font-medium text-amber"
          >
            <span className="truncate font-mono">{tag.label}</span>
            <span className="shrink-0 rounded bg-amber/15 px-1 py-0.25 font-mono text-[10px] opacity-80">
              {tag.badge}
            </span>
            <button
              type="button"
              onClick={() => {
                setSelectedCodeTags((prev) => prev.filter((item) => item.key !== tag.key));
                textareaRef.current?.focus();
              }}
              aria-label={`移除 ${tag.label}`}
              className="ml-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-amber/75 transition-colors hover:bg-amber/20 hover:text-amber cursor-pointer"
            >
              <XIcon className="h-2.5 w-2.5" />
            </button>
          </span>
        ))}
      </div>
    ) : null;

  return (
    <div
      className={cn(
        "mx-auto w-full",
        variant === "hero" ? "max-w-2xl" : "max-w-3xl px-3 pb-4 pt-1 sm:px-4",
      )}
      style={
        variant === "docked"
          ? { paddingBottom: "max(1rem, env(safe-area-inset-bottom))" }
          : undefined
      }
    >
        <div
          {...dropHandlers}
          className={cn(
            "relative overflow-visible rounded-2xl border border-amber/35 bg-surface transition-all duration-150",
            "shadow-[0_4px_24px_-6px_rgba(0,0,0,0.2)] dark:shadow-[0_10px_36px_-8px_rgba(0,0,0,0.5)]",
            "focus-within:border-amber/65 focus-within:ring-4 focus-within:ring-amber/8",
          )}
        >
          {dropOverlay}
          {autocompletePopover}
          {attachmentBar}
          {selectedSkillTagBar}
          {selectedCodeTagBar}
          <textarea
            ref={textareaRef}
            rows={variant === "hero" ? 3 : 2}
            value={voicePreview ?? draft}
            disabled={disabled}
            onChange={(e) => {
              setDraft(e.target.value);
              autoResize(e.target, 260);
            }}
            onKeyDown={handleKeyDown}
            onPaste={handlePaste}
            placeholder={
              voice.listening
                ? voice.loading
                  ? "正在聆听（模型下载中）……点击麦克风或按 Esc 结束"
                  : "正在聆听……点击麦克风或按 Esc 结束"
                : isRunning
                  ? "输入追问内容，或按 Esc 中断当前生成..."
                  : turnMode === "image" ? "描述你想生成的图片…"
                  : turnMode === "code" ? "描述编程任务，输入 @ 引用文件…"
                  : "询问任何问题，或描述任务。输入 / 使用技能，@ 引用文件…"
            }
            className={cn(
              "max-h-56 w-full resize-none bg-transparent px-3.5 pt-3.5 pb-2 font-mono text-base leading-relaxed sm:px-4 sm:text-[13.5px] text-ink placeholder:font-sans placeholder:text-[14px] placeholder:text-ink-dim focus:outline-none",
              variant === "hero" && "min-h-[84px]",
            )}
          />

          <div className="flex items-center justify-between gap-2 rounded-b-2xl border-t border-border/60 bg-sidebar/40 px-3 py-2">
            {/* Left: Attachments + Claude Code Project Directory Picker */}
            <div ref={wsPickerRef} className="relative flex min-w-0 items-center gap-1">
              {attachmentButton}
              {turnMode === "code" && (
                <button
                  type="button"
                  onClick={toggleWorkspacePicker}
                  title={workspacePath || "选择项目工作区"}
                  className={cn(
                    "inline-flex h-8 min-w-0 max-w-20 items-center gap-1 rounded-xl px-1.5 text-xs transition-colors cursor-pointer min-[380px]:max-w-[144px] sm:max-w-[240px] sm:gap-1.5 sm:px-2.5",
                    "text-amber hover:bg-surface-hover",
                    wsOpen && "bg-surface-hover",
                  )}
                >
                  <FolderIcon className="h-3.5 w-3.5 shrink-0" />
                  <span className="truncate font-mono font-medium">{workspaceFolderName}</span>
                  <ChevronDownIcon
                    className={cn(
                      "h-3 w-3 shrink-0 opacity-75 transition-transform",
                      wsOpen && "rotate-180",
                    )}
                  />
                </button>
              )}

              {turnMode === "code" && wsOpen && (
                <div
                  className={cn(
                    "absolute left-0 z-50 max-h-[70dvh] w-96 max-w-[calc(100vw-1.5rem)] overflow-y-auto overscroll-contain rounded-2xl border border-border-strong/80 bg-surface p-2 shadow-2xl",
                    variant === "hero" ? "top-full mt-2" : "bottom-full mb-2",
                  )}
                >
                  {/* Manual Path Input + Native macOS Finder Picker */}
                  <div className="flex items-center gap-1.5 pb-2">
                    <input
                      type="text"
                      value={wsManualInput}
                      onChange={(e) => setWsManualInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && wsManualInput.trim()) {
                          e.preventDefault();
                          void handleSelectWorkspacePath(wsManualInput.trim());
                        }
                      }}
                      placeholder="输入项目绝对路径回车确认..."
                      className="h-8 min-w-0 flex-1 rounded-xl border border-border bg-canvas/70 px-2.5 font-mono text-[11px] text-ink placeholder:font-sans placeholder:text-ink-dim focus:border-border-strong focus:outline-none"
                    />
                    {onPickWorkspace && (
                      <button
                        type="button"
                        onClick={() => void handleNativeFolderPick()}
                        className="inline-flex h-8 shrink-0 items-center gap-1 rounded-xl border border-border bg-sidebar px-2.5 text-[11px] font-medium text-ink transition-colors hover:border-border-strong hover:bg-surface-hover cursor-pointer"
                        title="打开 macOS Finder 选择文件夹"
                      >
                        <FolderIcon className="h-3.5 w-3.5 text-amber" />
                        <span>浏览</span>
                      </button>
                    )}
                  </div>

                  {/* Current Browsing Directory Header */}
                  {wsData && (
                    <div className="mb-1.5 flex items-center justify-between gap-1.5 rounded-lg bg-sidebar/70 px-2 py-1">
                      <div className="flex min-w-0 items-center gap-1.5">
                        {wsData.parentDir && (
                          <button
                            type="button"
                            onClick={() => void loadWorkspaceDir(wsData.parentDir!)}
                            className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md text-ink-muted hover:bg-surface hover:text-ink cursor-pointer"
                            title="返回上级目录"
                          >
                            <ArrowUpIcon className="h-3 w-3" />
                          </button>
                        )}
                        <span
                          className="truncate font-mono text-[10px] text-ink-dim"
                          title={wsData.currentDir}
                        >
                          {wsData.currentDir}
                        </span>
                      </div>
                      <button
                        type="button"
                        onClick={() => void handleSelectWorkspacePath(wsData.currentDir)}
                        className="shrink-0 rounded-md bg-amber/15 px-1.5 py-0.5 text-[10px] font-medium text-amber hover:bg-amber/25 cursor-pointer"
                      >
                        选用此目录
                      </button>
                    </div>
                  )}

                  {/* Subdirectory List */}
                  <div className="max-h-56 overflow-y-auto">
                    {wsLoading ? (
                      <div className="py-6 text-center text-xs text-ink-dim">正在加载目录...</div>
                    ) : !wsData || wsData.entries.length === 0 ? (
                      <div className="py-6 text-center text-xs text-ink-dim">
                        当前目录下没有子文件夹
                      </div>
                    ) : (
                      <div className="flex flex-col gap-0.5">
                        {wsData.entries.map((entry) => {
                          const isSelected = workspacePath === entry.path;
                          return (
                            <div
                              key={entry.path}
                              className={cn(
                                "group flex items-center justify-between gap-1.5 rounded-xl px-2 py-1.5 transition-colors",
                                isSelected
                                  ? "bg-surface-active text-ink"
                                  : "text-ink-muted hover:bg-surface-hover hover:text-ink",
                              )}
                            >
                              <button
                                type="button"
                                onClick={() => void handleSelectWorkspacePath(entry.path)}
                                className="flex min-w-0 flex-1 items-center gap-2 text-left cursor-pointer"
                              >
                                <FolderIcon
                                  className={cn(
                                    "h-3.5 w-3.5 shrink-0",
                                    entry.isGitRepo ? "text-amber" : "text-ink-dim",
                                  )}
                                />
                                <span className="truncate font-mono text-xs">{entry.name}</span>
                                {entry.isGitRepo && (
                                  <span className="shrink-0 rounded bg-amber/12 px-1 py-0.2 font-mono text-[9px] text-amber">
                                    git
                                  </span>
                                )}
                              </button>

                              <div className="flex shrink-0 items-center gap-1">
                                {isSelected && (
                                  <CheckIcon className="h-3.5 w-3.5 text-terracotta" />
                                )}
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    void loadWorkspaceDir(entry.path);
                                  }}
                                  className="flex h-5 w-5 items-center justify-center rounded-md text-ink-dim hover:bg-surface hover:text-ink cursor-pointer"
                                  title="进入子目录"
                                >
                                  <ChevronIcon className="h-3 w-3" />
                                </button>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>

            {rightControls}
          </div>
        </div>

      {/* Subtle Bottom Status Strip (only while generating) */}
      {isRunning && (
        <div className="mt-2 flex h-4 items-center justify-between px-2 font-mono text-[11px] text-ink-dim">
          <div className="flex items-center gap-2">
            <span className="flex items-center gap-1" aria-label="Generating">
              {[0, 1, 2, 3, 4].map((idx) => (
                <span
                  key={idx}
                  style={{ animationDelay: `${idx * 120}ms` }}
                  className={cn(
                    "claude-dot inline-block h-1.5 w-1.5 rounded-[2px]",
                    "bg-terracotta",
                  )}
                />
              ))}
            </span>
            <span className="text-ink-muted">
              <span role="status">{phase}</span> · <strong className="font-medium text-ink">esc</strong> 中断
              <LiveTpsText />
            </span>
          </div>
        </div>
      )}
    </div>
  );
});
