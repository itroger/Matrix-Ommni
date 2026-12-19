import { ChatIcon, CheckIcon, InlineMarkdown, XIcon } from "@matrix-agent/markdown-renderer";
import type { FormField, FormRequest } from "@matrix-agent/shared-types";
import { useEffect, useState } from "react";
import { cn } from "../../lib/cn.ts";
import { Button } from "../ui/button.tsx";

export interface FormBannerProps {
  form: FormRequest;
  onReply: (formId: string, answer: Record<string, string | number | boolean | string[]>) => void;
  onCancel: (formId: string) => void;
}

type AnswerValue = string | number | boolean | string[];

function initialValue(field: FormField): AnswerValue | undefined {
  if (field.default !== undefined) return field.default as AnswerValue;
  if (field.type === "boolean") return false;
  if (field.type === "multiselect") return [];
  return undefined;
}

const inputClass =
  "h-9 w-full rounded-xl border border-border bg-canvas px-3 text-[13px] text-ink placeholder:text-ink-dim/70 transition-colors focus:border-terracotta/60 focus:outline-none focus:ring-2 focus:ring-terracotta/15";

/**
 * The `external` field's url comes from the agent/transport, so it is
 * untrusted input: only absolute http(s) URLs may become an href —
 * anything else (javascript:, file:, custom schemes) renders inert.
 */
function safeExternalHref(raw: unknown): string | null {
  if (typeof raw !== "string" || raw === "") return null;
  try {
    const url = new URL(raw);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

function OptionRow({
  selected,
  multiple,
  label,
  description,
  onClick,
}: {
  selected: boolean;
  multiple: boolean;
  label: string;
  description?: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      role={multiple ? "checkbox" : "radio"}
      aria-checked={selected}
      onClick={onClick}
      className={cn(
        "flex w-full items-start gap-2.5 rounded-xl border px-3 py-2 text-left transition-colors cursor-pointer",
        selected
          ? "border-terracotta/55 bg-terracotta/[0.07]"
          : "border-border bg-canvas/70 hover:border-border-strong hover:bg-surface-hover/60",
      )}
    >
      <span
        className={cn(
          "mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center border transition-colors",
          multiple ? "rounded-[5px]" : "rounded-full",
          selected ? "border-terracotta bg-terracotta text-terracotta-fg" : "border-border-strong",
        )}
      >
        {selected && <CheckIcon className="h-2.5 w-2.5" />}
      </span>
      <div className="min-w-0 flex-1">
        <InlineMarkdown
          text={label}
          block
          className={cn(
            "text-[13px] leading-5",
            selected ? "font-medium text-ink" : "text-ink-muted",
          )}
        />
        {description && (
          <InlineMarkdown
            text={description}
            block
            className="mt-0.5 text-xs leading-5 text-ink-dim"
          />
        )}
      </div>
    </button>
  );
}

export function FormBanner({ form, onReply, onCancel }: FormBannerProps) {
  const [values, setValues] = useState<Record<string, AnswerValue>>({});
  const [error, setError] = useState<string | null>(null);
  const visibleFields = form.fields.filter((field) => !field.hidden);

  useEffect(() => {
    const next: Record<string, AnswerValue> = {};
    for (const field of form.fields) {
      const value = initialValue(field);
      if (value !== undefined) next[field.key] = value;
    }
    setValues(next);
    setError(null);
  }, [form]);

  const update = (key: string, value: AnswerValue) => {
    setValues((prev) => ({ ...prev, [key]: value }));
  };

  const submit = () => {
    for (const field of form.fields) {
      if (!field.required) continue;
      const value = values[field.key];
      const missing =
        value === undefined || value === "" || (Array.isArray(value) && value.length === 0);
      if (missing) {
        setError(`请填写：${field.title ?? field.key}`);
        return;
      }
    }
    const answer: Record<string, AnswerValue> = {};
    for (const field of form.fields) {
      if (field.type === "external") continue;
      const value = values[field.key];
      if (value !== undefined) answer[field.key] = value;
    }
    setError(null);
    onReply(form.id, answer);
  };

  return (
    <div className="w-full overflow-hidden rounded-2xl border border-amber/40 bg-surface">
      {/* Header */}
      <div className="flex items-start gap-3 border-b border-border/60 bg-amber/[0.06] px-4 py-3">
        <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-amber/15 text-amber">
          <ChatIcon className="h-4 w-4" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <InlineMarkdown
              text={form.title}
              className="text-[14px] font-semibold leading-5 text-ink"
            />
            <span className="rounded-full border border-amber/30 bg-amber/10 px-2 py-0.5 font-mono text-[10px] text-amber">
              {visibleFields.length} 项待填写
            </span>
          </div>
          <p className="mt-0.5 text-xs leading-5 text-ink-dim">
            请完成以下内容，Agent 将继续执行。
          </p>
        </div>
        <span className="mt-1.5 h-2 w-2 shrink-0 animate-pulse rounded-full bg-amber" />
      </div>

      {/* Fields */}
      <div className="max-h-[52vh] space-y-4 overflow-y-auto overscroll-contain px-4 py-3.5">
        {visibleFields.map((field, index) => {
          const label = field.title ?? field.key;
          const value = values[field.key];
          const options = field.options ?? [];
          const externalHref =
            field.type === "external" ? safeExternalHref((field as { url?: string }).url) : null;
          return (
            <div key={field.key} className="flex flex-col gap-1.5">
              <div className="flex items-baseline gap-1.5 text-[13px] text-ink">
                <span className="shrink-0 font-mono text-[11px] text-ink-dim">
                  {String(index + 1).padStart(2, "0")}
                </span>
                <div className="font-medium leading-5">
                  <InlineMarkdown text={label} />
                  {field.required && <span className="ml-0.5 text-crimson">*</span>}
                </div>
              </div>
              {field.description && (
                <InlineMarkdown
                  text={field.description}
                  block
                  className="pl-0 text-xs leading-5 text-ink-dim sm:pl-7"
                />
              )}

              <div className="pl-0 sm:pl-7">
                {field.type === "boolean" ? (
                  <button
                    type="button"
                    role="switch"
                    aria-checked={value === true}
                    onClick={() => update(field.key, value !== true)}
                    className="inline-flex items-center gap-2.5 cursor-pointer"
                  >
                    <span
                      className={cn(
                        "relative h-5 w-9 rounded-full transition-colors",
                        value === true ? "bg-terracotta" : "bg-surface-active",
                      )}
                    >
                      <span
                        className={cn(
                          "absolute top-0.5 h-4 w-4 rounded-full bg-white shadow transition-all",
                          value === true ? "left-[18px]" : "left-0.5",
                        )}
                      />
                    </span>
                    <span className="text-xs text-ink-muted">{value === true ? "是" : "否"}</span>
                  </button>
                ) : field.type === "multiselect" ? (
                  <div role="group" className="grid gap-1.5">
                    {options.map((option) => {
                      const selected = Array.isArray(value) ? value : [];
                      const checked = selected.includes(option.value);
                      return (
                        <OptionRow
                          key={option.value}
                          multiple
                          selected={checked}
                          label={option.label}
                          {...(option.description ? { description: option.description } : {})}
                          onClick={() =>
                            update(
                              field.key,
                              checked
                                ? selected.filter((item) => item !== option.value)
                                : [...selected, option.value],
                            )
                          }
                        />
                      );
                    })}
                    {options.length === 0 && <span className="text-xs text-ink-dim">无可选项</span>}
                  </div>
                ) : options.length > 0 ? (
                  <div role="radiogroup" aria-label={label} className="grid gap-1.5">
                    {options.map((option) => (
                      <OptionRow
                        key={option.value}
                        multiple={false}
                        selected={value === option.value}
                        label={option.label}
                        {...(option.description ? { description: option.description } : {})}
                        onClick={() => update(field.key, option.value)}
                      />
                    ))}
                  </div>
                ) : field.type === "number" || field.type === "integer" ? (
                  <input
                    type="number"
                    value={typeof value === "number" ? value : ""}
                    onChange={(e) =>
                      update(field.key, e.target.value === "" ? "" : Number(e.target.value))
                    }
                    className={cn(inputClass, "font-mono")}
                  />
                ) : field.type === "external" ? (
                  externalHref ? (
                    <a
                      href={externalHref}
                      target="_blank"
                      rel="noreferrer noopener"
                      className="inline-flex items-center gap-1.5 text-[13px] text-amber underline underline-offset-4"
                    >
                      打开外部表单
                    </a>
                  ) : (
                    <span className="inline-flex items-center gap-1.5 text-[13px] text-ink-dim">
                      外部表单链接无效（仅支持 http/https）
                    </span>
                  )
                ) : (
                  <input
                    type="text"
                    value={typeof value === "string" ? value : ""}
                    placeholder={field.placeholder}
                    onChange={(e) => update(field.key, e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                        e.preventDefault();
                        submit();
                      }
                    }}
                    className={inputClass}
                  />
                )}
              </div>
            </div>
          );
        })}
      </div>

      {/* Footer */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 bg-sidebar/40 px-3 py-2.5 sm:flex-nowrap sm:gap-3 sm:px-4">
        <div className="min-w-0 text-[11px] leading-5">
          {error ? (
            <span className="text-crimson">{error}</span>
          ) : (
            <span className="text-ink-dim">带 * 为必填项，提交后 agent 将继续执行。</span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Button variant="ghost" size="sm" onClick={() => onCancel(form.id)}>
            <XIcon className="h-3.5 w-3.5" />
            取消
          </Button>
          <Button variant="primary" size="sm" onClick={submit}>
            <CheckIcon className="h-3.5 w-3.5" />
            提交回答
          </Button>
        </div>
      </div>
    </div>
  );
}
