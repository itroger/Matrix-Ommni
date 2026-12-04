"use client";

import type { FormField, FormRequest } from "@matrix-agent/shared-types";
import { useEffect, useState } from "react";
import { CheckIcon, XIcon } from "../icons.tsx";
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

export function FormBanner({ form, onReply, onCancel }: FormBannerProps) {
  const [values, setValues] = useState<Record<string, AnswerValue>>({});
  const [error, setError] = useState<string | null>(null);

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
        value === undefined ||
        value === "" ||
        (Array.isArray(value) && value.length === 0);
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
    <div className="mx-auto mb-3 w-full max-w-3xl rounded-xl border border-amber/45 bg-surface px-4 py-3 shadow-lg">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="rounded-md bg-amber/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-amber">
            OPENCODE QUESTION
          </span>
          <span className="text-xs font-semibold text-ink">{form.title}</span>
        </div>
        <span className="font-mono text-[11px] text-ink-dim">{form.fields.length} fields</span>
      </div>

      <div className="mt-2 flex flex-col gap-2.5">
        {form.fields.map((field) => {
          if (field.hidden) return null;
          const label = field.title ?? field.key;
          const value = values[field.key];
          return (
            <label key={field.key} className="flex flex-col gap-1 text-xs text-ink">
              <span className="font-medium">
                {label}
                {field.required && <span className="text-crimson"> *</span>}
              </span>
              {field.description && (
                <span className="text-[11px] text-ink-dim">{field.description}</span>
              )}
              {field.type === "boolean" ? (
                <input
                  type="checkbox"
                  checked={value === true}
                  onChange={(e) => update(field.key, e.target.checked)}
                  className="h-4 w-4 accent-[var(--terracotta)]"
                />
              ) : field.type === "multiselect" ? (
                <div className="flex flex-wrap gap-2">
                  {(field.options ?? []).map((option) => {
                    const selected = Array.isArray(value) ? value : [];
                    return (
                      <label
                        key={option.value}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-sidebar px-2 py-1 text-[11px]"
                      >
                        <input
                          type="checkbox"
                          checked={selected.includes(option.value)}
                          onChange={(e) => {
                            const next = e.target.checked
                              ? [...selected, option.value]
                              : selected.filter((item) => item !== option.value);
                            update(field.key, next);
                          }}
                          className="h-3.5 w-3.5 accent-[var(--terracotta)]"
                        />
                        {option.label}
                      </label>
                    );
                  })}
                </div>
              ) : field.options && field.options.length > 0 ? (
                <select
                  value={typeof value === "string" ? value : ""}
                  onChange={(e) => update(field.key, e.target.value)}
                  className="h-8 rounded-lg border border-border bg-canvas px-2 text-xs text-ink focus:border-border-strong focus:outline-none"
                >
                  <option value="">请选择…</option>
                  {field.options.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
              ) : field.type === "number" || field.type === "integer" ? (
                <input
                  type="number"
                  value={typeof value === "number" ? value : ""}
                  onChange={(e) =>
                    update(field.key, e.target.value === "" ? "" : Number(e.target.value))
                  }
                  className="h-8 rounded-lg border border-border bg-canvas px-2 font-mono text-xs text-ink focus:border-border-strong focus:outline-none"
                />
              ) : field.type === "external" ? (
                <a
                  href={String((field as { url?: string }).url ?? "")}
                  target="_blank"
                  rel="noreferrer"
                  className="text-[11px] text-amber underline"
                >
                  打开外部表单
                </a>
              ) : (
                <input
                  type="text"
                  value={typeof value === "string" ? value : ""}
                  placeholder={field.placeholder}
                  onChange={(e) => update(field.key, e.target.value)}
                  className="h-8 rounded-lg border border-border bg-canvas px-2 text-xs text-ink focus:border-border-strong focus:outline-none"
                />
              )}
            </label>
          );
        })}
      </div>

      {error && <p className="mt-2 text-[11px] text-crimson">{error}</p>}

      <div className="mt-3 flex items-center gap-2">
        <Button variant="primary" size="sm" onClick={submit}>
          <CheckIcon className="h-3.5 w-3.5" />
          提交回答
        </Button>
        <Button variant="secondary" size="sm" onClick={() => onCancel(form.id)}>
          <XIcon className="h-3.5 w-3.5" />
          取消
        </Button>
      </div>
    </div>
  );
}
