import { parseInlineMarkdown } from "@matrix-agent/markdown-renderer/inline";
import type { FormField, FormRequest } from "@matrix-agent/shared-types";
import type { KeyBinding, TextareaRenderable } from "@opentui/core";
import { useKeyboard } from "@opentui/solid";
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  onCleanup,
  onMount,
  Show,
  untrack,
} from "solid-js";
import { useApp } from "../state/app-context.tsx";
import { Tone } from "./Tone.tsx";

type AnswerValue = string | number | boolean | string[];

/** Interactive shapes the TUI wizard can drive with the keyboard. */
type FieldKind = "select" | "multiselect" | "text";

const FORM_TEXT_BINDINGS: KeyBinding[] = [
  { name: "return", action: "submit" },
  { name: "kpenter", action: "submit" },
];

function initialFieldValue(field: FormField): AnswerValue | undefined {
  if (field.default !== undefined) return field.default as AnswerValue;
  if (field.type === "boolean") return false;
  if (field.type === "multiselect") return [];
  return undefined;
}

function fieldKind(field: FormField): FieldKind {
  if (field.type === "multiselect") return "multiselect";
  // Booleans render as a 是/否 choice so every non-text field is navigable.
  if (field.type === "boolean") return "select";
  if ((field.options?.length ?? 0) > 0) return "select";
  return "text";
}

interface FieldOption {
  value: string | number | boolean;
  label: string;
  description?: string;
}

function fieldOptions(field: FormField): FieldOption[] {
  if (field.type === "boolean") {
    return [
      { value: true, label: "是" },
      { value: false, label: "否" },
    ];
  }
  return (field.options ?? []).map((option) => ({
    value: option.value,
    label: option.label,
    ...(option.description ? { description: option.description } : {}),
  }));
}

function InlineMarkdownText(props: { text: string; fg?: string; bold?: boolean }) {
  return (
    <For each={parseInlineMarkdown(props.text)}>
      {(segment) => (
        <Tone
          fg={props.fg}
          bold={props.bold || segment.bold}
          italic={segment.italic}
          underline={segment.code}
        >
          {segment.text}
        </Tone>
      )}
    </For>
  );
}

/** Single-line answer input; owns textarea focus while mounted. */
function TextFieldInput(props: { field: FormField; onSubmit: (text: string) => void }) {
  const app = useApp();
  const t = () => app.theme();
  let ref: TextareaRenderable | undefined;

  onMount(() => {
    queueMicrotask(() => {
      if (ref && !ref.isDestroyed) ref.focus();
    });
  });
  onCleanup(() => {
    if (ref && !ref.isDestroyed) ref.blur();
  });

  return (
    <textarea
      ref={(el) => {
        ref = el;
      }}
      width="100%"
      height={1}
      keyBindings={FORM_TEXT_BINDINGS}
      placeholder={props.field.placeholder}
      placeholderColor={t().textDim}
      textColor={t().textBright}
      focusedTextColor={t().textBright}
      backgroundColor="transparent"
      focusedBackgroundColor="transparent"
      cursorColor={t().textBright}
      onSubmit={() => {
        if (ref && !ref.isDestroyed) props.onSubmit(ref.plainText);
      }}
    />
  );
}

/** Editor for the currently focused field (remounted per field via keyed Show). */
function FieldEditor(props: {
  field: FormField;
  kind: FieldKind;
  optionIdx: () => number;
  setOptionIdx: (idx: number) => void;
  selected: () => AnswerValue | undefined;
  onToggle: (option: FieldOption) => void;
  onChoose: (option: FieldOption) => void;
  onText: (text: string) => void;
}) {
  const app = useApp();
  const t = () => app.theme();
  const options = fieldOptions(props.field);

  return (
    <box flexDirection="column" gap={1}>
      <box flexDirection="column">
        <text fg={t().textBright} wrapMode="word">
          <InlineMarkdownText text={props.field.title ?? props.field.key} bold />
          <Show when={props.field.required}>
            <Tone fg={t().error}> *</Tone>
          </Show>
        </text>
        <Show when={props.field.description}>
          <text fg={t().textMuted} wrapMode="word">
            <InlineMarkdownText text={props.field.description ?? ""} />
          </text>
        </Show>
      </box>

      <Show
        when={props.kind === "text"}
        fallback={
          <box flexDirection="column" gap={0}>
            <For each={options}>
              {(option, idx) => {
                const active = () => props.optionIdx() === idx();
                const checked = () =>
                  props.kind === "multiselect"
                    ? Array.isArray(props.selected()) &&
                      (props.selected() as string[]).includes(String(option.value))
                    : props.selected() === option.value;
                return (
                  <box
                    width="100%"
                    flexDirection="row"
                    paddingX={1}
                    backgroundColor={active() ? t().bgHighlight : "transparent"}
                    onMouseMove={() => props.setOptionIdx(idx())}
                    onMouseUp={() =>
                      props.kind === "multiselect" ? props.onToggle(option) : props.onChoose(option)
                    }
                  >
                    <text fg={active() ? t().primary : t().textDim} wrapMode="none">
                      {active() ? "▸ " : "  "}
                    </text>
                    <text fg={checked() ? t().textBright : t().textMuted} wrapMode="none">
                      {props.kind === "multiselect"
                        ? checked()
                          ? "◉ "
                          : "○ "
                        : checked()
                          ? "● "
                          : "○ "}
                      <InlineMarkdownText text={option.label} />
                      <Show when={option.description}>
                        <Tone fg={t().textDim}> · </Tone>
                        <InlineMarkdownText text={option.description ?? ""} fg={t().textDim} />
                      </Show>
                    </text>
                  </box>
                );
              }}
            </For>
            <Show when={options.length === 0}>
              <text fg={t().textDim} wrapMode="word">
                无可选项，enter 直接提交
              </text>
            </Show>
          </box>
        }
      >
        <TextFieldInput field={props.field} onSubmit={props.onText} />
      </Show>
    </box>
  );
}

/**
 * CLI counterpart of the Web `FormBanner`: renders the pending OpenCode
 * question form above the composer and walks its answerable fields one at a
 * time. Without it a Code-mode `question` tool call would block the turn
 * forever with no way to answer from the terminal.
 */
export function FormPrompt(props: { form: FormRequest; queueCount: number }) {
  const app = useApp();
  const t = () => app.theme();

  const answerable = createMemo(() =>
    props.form.fields.filter((field) => !field.hidden && field.type !== "external"),
  );

  const seedValues: Record<string, AnswerValue> = {};
  for (const field of props.form.fields) {
    const value = initialFieldValue(field);
    if (value !== undefined) seedValues[field.key] = value;
  }
  const [values, setValues] = createSignal<Record<string, AnswerValue>>(seedValues);

  const [fieldIdx, setFieldIdx] = createSignal(0);
  const [optionIdx, setOptionIdx] = createSignal(0);
  const [error, setError] = createSignal<string | null>(null);

  const currentField = createMemo(() => answerable()[fieldIdx()]);
  const kind = createMemo(() => {
    const field = currentField();
    return field ? fieldKind(field) : "text";
  });

  // Re-seed the option cursor whenever the wizard moves to another field.
  createEffect(() => {
    const field = currentField();
    const options = field ? fieldOptions(field) : [];
    const seed = field ? untrack(() => values()[field.key]) : undefined;
    const idx = options.findIndex((option) => option.value === seed);
    setOptionIdx(Math.max(idx, 0));
  });

  const commitValue = (key: string, value: AnswerValue) => {
    setValues((prev) => ({ ...prev, [key]: value }));
  };

  const toggleOption = (field: FormField, option: FieldOption) => {
    const current = values()[field.key];
    const selected = Array.isArray(current) ? (current as string[]) : [];
    const next = selected.includes(String(option.value))
      ? selected.filter((item) => item !== String(option.value))
      : [...selected, String(option.value)];
    commitValue(field.key, next);
  };

  const submitForm = () => {
    // Final validation across every answerable field before submitting.
    for (let i = 0; i < answerable().length; i++) {
      const field = answerable()[i]!;
      if (!field.required) continue;
      const value = values()[field.key];
      const missing =
        value === undefined || value === "" || (Array.isArray(value) && value.length === 0);
      if (missing) {
        setFieldIdx(i);
        setError(`请填写：${field.title ?? field.key}`);
        return;
      }
    }
    setError(null);
    const answer: Record<string, AnswerValue> = {};
    for (const field of props.form.fields) {
      if (field.type === "external") continue;
      const value = values()[field.key];
      if (value !== undefined) answer[field.key] = value;
    }
    void app.replyForm(props.form.id, answer);
  };

  const advance = () => {
    const field = currentField();
    if (!field) return;
    if (field.required) {
      const value = values()[field.key];
      const missing =
        value === undefined || value === "" || (Array.isArray(value) && value.length === 0);
      if (missing) {
        setError(`请填写：${field.title ?? field.key}`);
        return;
      }
    }
    setError(null);
    if (fieldIdx() + 1 < answerable().length) {
      setFieldIdx(fieldIdx() + 1);
    } else {
      submitForm();
    }
  };

  const commitText = (raw: string) => {
    const field = currentField();
    if (!field) return;
    const text = raw.trim();
    if (field.type === "number" || field.type === "integer") {
      const num = Number(text);
      commitValue(field.key, text !== "" && Number.isFinite(num) ? num : text);
    } else {
      commitValue(field.key, text);
    }
    advance();
  };

  const chooseOption = (field: FormField, option: FieldOption) => {
    commitValue(field.key, option.value);
    advance();
  };

  useKeyboard((key) => {
    if (app.activeModal() !== "none") return;
    const field = currentField();
    if (!field || kind() === "text") return; // the textarea owns text input

    const options = fieldOptions(field);
    if (key.name === "up") {
      setOptionIdx((i) => (i - 1 + options.length) % options.length);
      return;
    }
    if (key.name === "down") {
      setOptionIdx((i) => (i + 1) % options.length);
      return;
    }
    if (kind() === "multiselect") {
      if (key.name === "space") {
        const option = options[optionIdx()];
        if (option) toggleOption(field, option);
        return;
      }
      if (key.name === "return" || key.name === "kpenter") {
        advance();
      }
      return;
    }
    if (key.name === "return" || key.name === "kpenter" || key.name === "tab") {
      const option = options[optionIdx()];
      if (option) chooseOption(field, option);
    }
  });

  const footerHint = createMemo(() => {
    if (kind() === "text") return "输入回答 · enter 提交";
    if (kind() === "multiselect") return "↑/↓ 选择 · space 勾选 · enter 提交";
    return "↑/↓ 选择 · enter 确认";
  });

  return (
    <box
      width="100%"
      flexShrink={0}
      flexDirection="column"
      border={["left"]}
      borderStyle="heavy"
      borderColor={t().warning}
      backgroundColor={t().bgPanel}
      paddingX={2}
      paddingY={1}
      gap={1}
    >
      <box width="100%" flexDirection="row" justifyContent="space-between">
        <text fg={t().warning} wrapMode="none" truncate={true}>
          <Tone bold={true}>? Question</Tone>
          <Tone fg={t().textMuted}> · </Tone>
          <InlineMarkdownText text={props.form.title} fg={t().textMuted} />
        </text>
        <text fg={t().textDim} wrapMode="none" flexShrink={0}>
          <Show when={props.queueCount > 1}>{props.queueCount} pending · </Show>
          <Show when={answerable().length > 0}>
            field {fieldIdx() + 1}/{answerable().length} ·{" "}
          </Show>
          esc cancel
        </text>
      </box>

      <Show
        when={currentField()}
        keyed
        fallback={
          <text fg={t().textMuted} wrapMode="word">
            该表单没有可在此填写的字段（如外部链接表单），请在 Web 端作答。
          </text>
        }
      >
        {(fld) => (
          <FieldEditor
            field={fld}
            kind={fieldKind(fld)}
            optionIdx={optionIdx}
            setOptionIdx={setOptionIdx}
            selected={() => values()[fld.key]}
            onToggle={(option) => toggleOption(fld, option)}
            onChoose={(option) => chooseOption(fld, option)}
            onText={commitText}
          />
        )}
      </Show>

      <box flexDirection="row" justifyContent="space-between" width="100%">
        <text fg={error() ? t().error : t().textDim} wrapMode="none" truncate={true}>
          {error() ?? "带 * 为必填项，提交后 agent 将继续执行。"}
        </text>
        <text fg={t().textDim} wrapMode="none" flexShrink={0}>
          {footerHint()}
        </text>
      </box>
    </box>
  );
}
