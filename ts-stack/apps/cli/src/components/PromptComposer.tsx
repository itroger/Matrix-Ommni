import os from "node:os";
import type { KeyBinding, TextareaRenderable } from "@opentui/core";
import { useKeyboard, useTerminalDimensions } from "@opentui/solid";
import type { ChatWorkspaceSkillSummary } from "@matrix-agent/client-sdk";
import { formatModelDisplayName } from "@matrix-agent/shared-types";
import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js";
import type { OpenCodeFsEntry } from "@matrix-agent/shared-types";
import { matchSlashSuggestions } from "../commands.ts";
import { useApp } from "../state/app-context.tsx";
import { isEscapeKey } from "../ui/keys.ts";
import { KnightRiderSpinner } from "./Spinner.tsx";
import { Tone } from "./Tone.tsx";

const PROMPT_KEY_BINDINGS: KeyBinding[] = [
  { name: "return", action: "submit" },
  { name: "kpenter", action: "submit" },
  { name: "return", shift: true, action: "newline" },
  { name: "return", meta: true, action: "newline" },
  { name: "j", ctrl: true, action: "newline" },
];

function shortenHomePath(fullPath: string): string {
  const home = os.homedir();
  if (home && fullPath.startsWith(home)) {
    return `~${fullPath.slice(home.length) || "/"}`;
  }
  return fullPath;
}

export interface PromptComposerProps {
  variant?: "home" | "session";
  disabled?: boolean;
}

/**
 * Faithful OpenCode V2 `packages/tui/src/component/prompt/index.tsx` +
 * `metadata.tsx` + `feature-plugins/prompt/footer.tsx`:
 * - Prompt Box (`bgElement`, heavy left accent border): `<textarea>` + `<Agent> · <Model> <Provider>`
 * - Prompt Footer Row (`height={1}`, `marginTop={1}`):
 *   - Left: `ctrl+x ...` (when leader) | `<KnightRiderSpinner /> esc interrupt` (when running) | workspace path (when idle)
 *   - Right: keybind hints & MCP count
 */
export function PromptComposer(props: PromptComposerProps) {
  const app = useApp();
  const dims = useTerminalDimensions();
  const t = () => app.theme();

  let textareaRef: TextareaRenderable | undefined;
  const [draft, setDraft] = createSignal("");
  const [lineCount, setLineCount] = createSignal(1);
  const [acCursor, setAcCursor] = createSignal(0);
  const [acDismissedForText, setAcDismissedForText] = createSignal<string | undefined>(undefined);
  const [historyIdx, setHistoryIdx] = createSignal(-1);
  const [savedUnsentDraft, setSavedUnsentDraft] = createSignal("");
  const [locationHovered, setLocationHovered] = createSignal(false);

  const canFocusEditor = createMemo(
    () =>
      !props.disabled &&
      app.activeModal() === "none" &&
      app.pendingApprovals().length === 0 &&
      app.pendingForms().length === 0 &&
      !app.leaderActive(),
  );

  onMount(() => {
    queueMicrotask(() => {
      if (canFocusEditor()) textareaRef?.focus();
    });
  });

  createEffect(() => {
    if (canFocusEditor()) {
      queueMicrotask(() => {
        if (canFocusEditor()) textareaRef?.focus();
      });
    } else {
      textareaRef?.blur();
    }
  });

  const [atFiles, setAtFiles] = createSignal<OpenCodeFsEntry[]>([]);
  const [selectedChatSkill, setSelectedChatSkill] = createSignal<ChatWorkspaceSkillSummary | null>(
    null,
  );
  const [selectedCodeTags, setSelectedCodeTags] = createSignal<
    Array<{
      kind: "skill" | "file" | "ref";
      key: string;
      label: string;
      badge: string;
      id?: string;
      insert?: string;
    }>
  >([]);

  createEffect(() => {
    if (app.mode() !== "chat") {
      setSelectedChatSkill(null);
    }
    if (app.mode() !== "code") {
      setSelectedCodeTags([]);
    }
  });

  const activeAtQuery = createMemo(() => {
    if (app.mode() !== "code") return null;
    const current = draft();
    if (!current || acDismissedForText() === current) return null;
    const match = current.match(/(?:^|\s)@([^\s]*)$/);
    return match ? match[1]! : null;
  });

  createEffect(() => {
    const q = activeAtQuery();
    if (q === null) {
      setAtFiles([]);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      void app.findWorkspaceFiles(q).then((entries) => {
        if (!cancelled) setAtFiles(entries.slice(0, 8));
      });
    }, 100);
    onCleanup(() => {
      cancelled = true;
      clearTimeout(timer);
    });
  });

  const slashSuggestions = createMemo(() => {
    const current = draft();
    if (!current || acDismissedForText() === current) return [];
    const atQ = activeAtQuery();
    if (atQ !== null) {
      const lower = atQ.toLowerCase();
      const refMatches = app
        .opencodeReferences()
        .filter((r) => !r.hidden && (!lower || r.name.toLowerCase().includes(lower)))
        .slice(0, 4)
        .map((r) => ({
          command: `@${r.name}`,
          description: r.description || r.path,
          keybindHint: "ref",
          insertMode: "at" as const,
          skill: undefined,
          codeSkillId: undefined,
          tagKind: "ref" as const,
        }));
      const fileMatches = atFiles().map((f) => ({
        command: `@${f.path}`,
        description: f.type === "directory" ? "directory" : "file",
        keybindHint: f.type,
        insertMode: "at" as const,
        skill: undefined,
        codeSkillId: undefined,
        tagKind: "file" as const,
      }));
      return [...refMatches, ...fileMatches].slice(0, 10);
    }
    if (app.mode() === "chat") {
      const skillCmdMatch = current.match(/^\/skill(?:\s+([^\s]*))?$/i);
      if (skillCmdMatch) {
        const q = (skillCmdMatch[1] ?? "").toLowerCase();
        const skillItems = app
          .chatSkills()
          .filter(
            (s) =>
              !q ||
              s.name.toLowerCase().includes(q) ||
              s.description.toLowerCase().includes(q),
          )
          .slice(0, 8)
          .map((s) => ({
            command: `/skill ${s.name}`,
            description: s.description,
            keybindHint: s.source === "workspace" ? "workspace" : "skill",
            insertMode: "chat-skill" as const,
            skill: s,
            codeSkillId: undefined,
            tagKind: undefined,
          }));
        if (skillItems.length > 0) return skillItems;
      }
    }
    const baseSlash = matchSlashSuggestions(
      current,
      app.mode() === "code" ? app.opencodeCommands() : [],
    ).map((item) => ({
      ...item,
      insertMode: "slash" as const,
      skill: undefined,
      codeSkillId: undefined,
      tagKind: undefined,
    }));
    if (app.mode() === "code") {
      const skillCmdMatch = current.match(/^\/skill(?:\s+([^\s]*))?$/i);
      if (skillCmdMatch) {
        const q = (skillCmdMatch[1] ?? "").toLowerCase();
        const codeSkillItems = app
          .opencodeSkills()
          .filter(
            (s) =>
              !q ||
              s.name.toLowerCase().includes(q) ||
              s.id.toLowerCase().includes(q),
          )
          .slice(0, 8)
          .map((s) => ({
            command: s.name,
            description: s.description || s.path,
            keybindHint: "skill",
            insertMode: "code-skill" as const,
            skill: undefined,
            codeSkillId: s.id,
            tagKind: "skill" as const,
          }));
        if (codeSkillItems.length > 0) return codeSkillItems;
      }
      const codeSlashMatch = current.match(/^\/([^\s]*)$/);
      if (codeSlashMatch) {
        const q = (codeSlashMatch[1] ?? "").toLowerCase();
        const showAllSkills = !q || "skill".startsWith(q);
        const codeSkillItems = app
          .opencodeSkills()
          .filter(
            (s) =>
              showAllSkills ||
              s.name.toLowerCase().includes(q) ||
              s.id.toLowerCase().includes(q),
          )
          .slice(0, 6)
          .map((s) => ({
            command: s.name,
            description: s.description || s.path,
            keybindHint: "skill",
            insertMode: "code-skill" as const,
            skill: undefined,
            codeSkillId: s.id,
            tagKind: "skill" as const,
          }));
        return [...baseSlash, ...codeSkillItems];
      }
    }
    return baseSlash;
  });

  createEffect(() => {
    const len = slashSuggestions().length;
    if (acCursor() >= len) {
      setAcCursor(Math.max(0, len - 1));
    }
  });

  const setEditorText = (text: string) => {
    if (textareaRef && !textareaRef.isDestroyed) {
      textareaRef.setText(text);
    }
    setDraft(text);
    setLineCount(Math.max(1, Math.min(7, text.split("\n").length)));
  };

  const applySuggestion = (
    command: string,
    insertMode: "slash" | "at" | "chat-skill" | "code-skill" = "slash",
    options?: {
      skill?: ChatWorkspaceSkillSummary;
      codeSkillId?: string;
      badge?: string;
      tagKind?: "skill" | "file" | "ref";
    },
  ) => {
    if (insertMode === "chat-skill" && options?.skill) {
      setSelectedChatSkill(options.skill);
      setEditorText("");
      setAcDismissedForText(undefined);
      return;
    }
    if (insertMode === "code-skill" && options?.codeSkillId) {
      const key = `skill:${options.codeSkillId}`;
      setSelectedCodeTags((prev) =>
        prev.some((t) => t.key === key)
          ? prev
          : [
              ...prev,
              {
                kind: "skill",
                key,
                label: command,
                badge: "skill",
                id: options.codeSkillId,
              },
            ],
      );
      setEditorText("");
      setAcDismissedForText(undefined);
      return;
    }
    if (insertMode === "at") {
      const kind = options?.tagKind === "ref" ? "ref" : "file";
      const key = `${kind}:${command}`;
      setSelectedCodeTags((prev) =>
        prev.some((t) => t.key === key)
          ? prev
          : [
              ...prev,
              {
                kind,
                key,
                label: command,
                badge: options?.badge || kind,
                insert: command,
              },
            ],
      );
      const next = draft().replace(/(^|\s)@([^\s]*)$/, "$1");
      setEditorText(next);
      setAcDismissedForText(undefined);
      return;
    }
    setEditorText(command);
    setAcDismissedForText(command);
    void submitCurrent();
  };

  const submitCurrent = async () => {
    const currentText = (
      textareaRef && !textareaRef.isDestroyed ? textareaRef.plainText : draft()
    ).trim();
    const activeSkill = app.mode() === "chat" ? selectedChatSkill() : null;
    const activeCodeTags = app.mode() === "code" ? selectedCodeTags() : [];
    if (!currentText && !activeSkill && activeCodeTags.length === 0) return;

    setEditorText("");
    setSelectedChatSkill(null);
    setSelectedCodeTags([]);
    setHistoryIdx(-1);
    setSavedUnsentDraft("");
    setAcDismissedForText(undefined);

    if (app.mode() === "code" && activeCodeTags.length > 0) {
      const skillTags = activeCodeTags.filter((tag) => tag.kind === "skill" && tag.id);
      const mentionPrefix = activeCodeTags
        .filter((tag) => tag.kind !== "skill" && tag.insert)
        .map((tag) => tag.insert!)
        .join(" ");
      for (const skillTag of skillTags) {
        await app.activateSkill(skillTag.id!, false);
      }
      const combined = [mentionPrefix, currentText].filter(Boolean).join(" ").trim();
      if (combined) {
        await app.submitPrompt(combined);
      }
      return;
    }

    const outgoing = activeSkill
      ? currentText
        ? `/skill ${activeSkill.name} ${currentText}`
        : `/skill ${activeSkill.name}`
      : currentText;
    await app.submitPrompt(outgoing);
  };

  useKeyboard((key) => {
    if (!canFocusEditor()) return;

    const suggestions = slashSuggestions();
    if (suggestions.length > 0) {
      if (isEscapeKey(key)) {
        key.preventDefault?.();
        key.stopPropagation?.();
        setAcDismissedForText(draft());
        return;
      }
      if (key.name === "up") {
        key.preventDefault?.();
        setAcCursor((i) => (i - 1 + suggestions.length) % suggestions.length);
        return;
      }
      if (key.name === "down") {
        key.preventDefault?.();
        setAcCursor((i) => (i + 1) % suggestions.length);
        return;
      }
      if (key.name === "tab") {
        key.preventDefault?.();
        const item = suggestions[acCursor()];
        if (item) {
          if (item.insertMode === "chat-skill" || item.insertMode === "code-skill" || item.insertMode === "at") {
            applySuggestion(item.command, item.insertMode, {
              skill: item.skill,
              codeSkillId: item.codeSkillId,
              badge: item.keybindHint,
              tagKind: item.tagKind,
            });
          } else {
            setEditorText(`${item.command} `);
            setAcDismissedForText(`${item.command} `);
          }
        }
        return;
      }
      if (key.name === "return" || key.name === "kpenter") {
        key.preventDefault?.();
        const item = suggestions[acCursor()];
        if (item) {
          applySuggestion(item.command, item.insertMode, {
            skill: item.skill,
            codeSkillId: item.codeSkillId,
            badge: item.keybindHint,
            tagKind: item.tagKind,
          });
        }
        return;
      }
    }

    if (key.name === "backspace" && draft() === "") {
      if (app.mode() === "chat" && selectedChatSkill() !== null) {
        key.preventDefault?.();
        key.stopPropagation?.();
        setSelectedChatSkill(null);
        return;
      }
      if (app.mode() === "code" && selectedCodeTags().length > 0) {
        key.preventDefault?.();
        key.stopPropagation?.();
        setSelectedCodeTags((prev) => prev.slice(0, -1));
        return;
      }
    }

    if (key.name === "tab") {
      key.preventDefault?.();
      key.stopPropagation?.();
      void app.toggleMode();
      return;
    }

    if (lineCount() === 1 && (key.name === "up" || key.name === "down")) {
      const hist = app.promptHistory();
      if (hist.length === 0) return;
      if (key.name === "up") {
        const nextIdx = Math.min(hist.length - 1, historyIdx() + 1);
        if (historyIdx() === -1) setSavedUnsentDraft(draft());
        setHistoryIdx(nextIdx);
        setEditorText(hist[nextIdx] ?? "");
      } else if (key.name === "down") {
        const nextIdx = historyIdx() - 1;
        if (nextIdx < 0) {
          setHistoryIdx(-1);
          setEditorText(savedUnsentDraft());
        } else {
          setHistoryIdx(nextIdx);
          setEditorText(hist[nextIdx] ?? "");
        }
      }
    }
  });

  const isNarrow = createMemo(() => dims().width < 52);

  const agentLabel = createMemo(() => (app.mode() === "code" ? "Code" : "Chat"));

  const modelSummary = createMemo(() => {
    const tier = app.modelTier();
    if (tier === "cloud-reasoning" || tier === "cloud-fast") {
      const cloud = app.health()?.services.cloud;
      // Cloud turns always run the provider-configured default model.
      const modelId = cloud?.model ?? "deepseek-flash";
      return {
        model: formatModelDisplayName(modelId.split("/").pop() ?? modelId),
        provider: "DeepSeek",
      };
    }
    if (app.mode() === "code") {
      return {
        model: app.localModelId() ?? "gemma-4-12B-it-8bit",
        provider: "MLX",
      };
    }
    return {
      model: app.localModelId() ?? "gemma-4-12B-it-8bit",
      provider: "MLX",
    };
  });

  const placeholderText = createMemo(() => {
    if (app.isRunning()) {
      return "Send a follow-up, or press esc to interrupt...";
    }
    return app.mode() === "code"
      ? "Ask to inspect, edit, or run commands..."
      : "Ask anything, or query Apple Notes / Calendar...";
  });

  return (
    <box width="100%" flexShrink={0} flexDirection="column" gap={0}>
      {/* Slash Command Autocomplete Popup */}
      <Show when={slashSuggestions().length > 0 && canFocusEditor()}>
        <box
          width="100%"
          flexDirection="column"
          backgroundColor={t().bgPanel}
          border={true}
          borderStyle="rounded"
          borderColor={t().border}
          paddingX={1}
          paddingY={0}
          marginBottom={0}
        >
          <For each={slashSuggestions()}>
            {(item, idx) => {
              const active = () => acCursor() === idx();
              return (
                <box
                  width="100%"
                  flexDirection="row"
                  justifyContent="space-between"
                  paddingX={1}
                  backgroundColor={active() ? t().bgHighlight : "transparent"}
                  onMouseMove={() => setAcCursor(idx())}
                  onMouseUp={() => applySuggestion(item.command, item.insertMode)}
                >
                  <text fg={active() ? t().primary : t().text} wrapMode="none" truncate={true}>
                    {active() ? "▸ " : "  "}
                    <b>{item.command}</b>
                    <Tone fg={active() ? t().textMuted : t().textDim}>  {item.description}</Tone>
                  </text>
                  <Show when={Boolean(item.keybindHint)}>
                    <text fg={t().textDim} wrapMode="none">
                      {item.keybindHint}
                    </text>
                  </Show>
                </box>
              );
            }}
          </For>
        </box>
      </Show>

      {/* OpenCode V2 Signature Left-Accent Prompt Box */}
      <box
        width="100%"
        flexDirection="column"
        border={["left"]}
        borderStyle="heavy"
        borderColor={app.activeModeColor()}
        backgroundColor={t().bgElement}
        paddingX={2}
        paddingY={1}
      >
        <Show when={app.mode() === "chat" && selectedChatSkill()}>
          {(skill) => (
            <box width="100%" flexDirection="row" paddingBottom={1} gap={1} alignItems="center">
              <text fg={app.activeModeColor()} wrapMode="none">
                <b>{`[${skill().name}]`}</b>
              </text>
              <text fg={t().textDim} wrapMode="none">
                {`${skill().source === "workspace" ? "workspace" : "skill"} · ⌫ 移除`}
              </text>
            </box>
          )}
        </Show>
        <Show when={app.mode() === "code" && selectedCodeTags().length > 0}>
          <box width="100%" flexDirection="row" flexWrap="wrap" paddingBottom={1} gap={1} alignItems="center">
            <For each={selectedCodeTags()}>
              {(tag) => (
                <text fg={app.activeModeColor()} wrapMode="none">
                  <b>{`[${tag.label}]`}</b>
                </text>
              )}
            </For>
            <text fg={t().textDim} wrapMode="none">
              ⌫ 移除
            </text>
          </box>
        </Show>
        <textarea
          ref={(el) => {
            textareaRef = el;
          }}
          width="100%"
          height={lineCount()}
          keyBindings={PROMPT_KEY_BINDINGS}
          placeholder={placeholderText()}
          placeholderColor={t().textDim}
          textColor={t().textBright}
          focusedTextColor={t().textBright}
          backgroundColor="transparent"
          focusedBackgroundColor="transparent"
          cursorColor={canFocusEditor() ? t().textBright : t().bgElement}
          onContentChange={() => {
            if (!textareaRef || textareaRef.isDestroyed) return;
            const nextText = textareaRef.plainText;
            setDraft(nextText);
            setLineCount(Math.max(1, Math.min(7, nextText.split("\n").length)));
          }}
          onSubmit={() => {
            if (slashSuggestions().length > 0) return;
            void submitCurrent();
          }}
        />

        {/* OpenCode V2 PromptMetadataRow (`<Agent> · <Model> <Tier>`) */}
        <box
          width="100%"
          flexDirection="row"
          flexShrink={0}
          paddingTop={1}
          gap={1}
          alignItems="center"
        >
          <text fg={app.activeModeColor()} wrapMode="none" flexShrink={0}>
            <b>{agentLabel()}</b>
          </text>
          <Show when={!isNarrow()}>
            <text fg={t().textDim} wrapMode="none" flexShrink={0}>
              ·
            </text>
            <text fg={t().textBright} wrapMode="none" truncate={true} flexShrink={1}>
              {modelSummary().model}
            </text>
            <text fg={t().textDim} wrapMode="none" flexShrink={0}>
              {modelSummary().provider}
            </text>
          </Show>
        </box>
      </box>

      {/* OpenCode V2 Prompt Footer Row (Bottom-left: Leader / KnightRiderSpinner + esc interrupt / Workspace Path) */}
      <box
        width="100%"
        height={1}
        flexShrink={0}
        marginTop={1}
        flexDirection="row"
        justifyContent="space-between"
        alignItems="center"
        gap={2}
      >
        <box flexGrow={1} flexShrink={1} minWidth={0} flexDirection="row" alignItems="center">
          <Show
            when={!app.leaderActive()}
            fallback={
              <text fg={t().warning} wrapMode="none" truncate={true}>
                <b>LEADER</b>{" "}
                <Tone fg={t().textMuted}>
                  n:new l:list m:tier b:bar t:theme h:home i:status q:quit
                </Tone>
              </text>
            }
          >
            <Show
              when={!app.isRunning()}
              fallback={
                <box flexDirection="row" alignItems="center" gap={2}>
                  <KnightRiderSpinner active={true} width={8} />
                  <text fg={t().textBright} wrapMode="none">
                    esc <Tone fg={t().textDim}>interrupt</Tone>
                    <Show when={app.liveTps() > 0}>
                      <Tone fg={t().textDim}> · {app.liveTps().toFixed(1)} tok/s</Tone>
                    </Show>
                  </text>
                </box>
              }
            >
              <text
                fg={locationHovered() ? t().textBright : t().textDim}
                wrapMode="none"
                truncate={true}
                onMouseOver={() => setLocationHovered(true)}
                onMouseOut={() => setLocationHovered(false)}
                onMouseUp={() => {
                  app.setActiveModal("status");
                  void app.refreshStatus();
                }}
              >
                {shortenHomePath(app.activeSession()?.workspacePath ?? app.options.directory)}
              </text>
            </Show>
          </Show>
        </box>

        {/* Right: MCP indicator (in session) + OpenCode V2 keybind hints */}
        <Show when={!isNarrow()}>
          <box flexDirection="row" alignItems="center" gap={2} flexShrink={0}>
            <Show when={props.variant === "session"}>
              <box
                onMouseUp={() => {
                  app.setActiveModal("status");
                  void app.refreshStatus();
                }}
              >
                <text fg={t().textDim} wrapMode="none">
                  <Tone fg={app.mcpTools().length > 0 ? t().success : t().textDim}>⊙ </Tone>
                  {app.mcpTools().length} MCP
                </text>
              </box>
            </Show>
            <text fg={t().textBright} wrapMode="none" flexShrink={0}>
              tab <Tone fg={t().textDim}>mode</Tone>
            </text>
            <text fg={t().textBright} wrapMode="none" flexShrink={0}>
              ctrl+p <Tone fg={t().textDim}>commands</Tone>
            </text>
          </box>
        </Show>
      </box>
    </box>
  );
}
