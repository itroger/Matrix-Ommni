"use client";

import type { TranscriptPart } from "@matrix-agent/shared-types";
import { useState } from "react";
import { cn } from "../../lib/cn.ts";
import { CheckIcon, ChevronIcon, XIcon } from "../icons.tsx";

/** Minimal tool shape shared by persisted parts and live `WebToolCall`s. */
type ToolPart = Pick<Extract<TranscriptPart, { kind: "tool" }>, "args" | "result" | "status">;

// ---------------------------------------------------------------------------
// Tool classification
// ---------------------------------------------------------------------------

const TODO_TOOLS = new Set(["todowrite", "todoread", "todo_write", "todo_read", "update_todos"]);
const QUESTION_TOOLS = new Set(["question", "ask_question", "askuserquestion", "ask_user"]);

export function isTodoTool(name: string): boolean {
  return TODO_TOOLS.has(name.toLowerCase());
}

export function isQuestionTool(name: string): boolean {
  return QUESTION_TOOLS.has(name.toLowerCase());
}

/** Friendly Chinese verb for common OpenCode / Mastra tools. */
export function friendlyToolLabel(name: string): string {
  const key = name.toLowerCase();
  const map: Record<string, string> = {
    read: "读取",
    write: "写入",
    edit: "编辑",
    multiedit: "批量编辑",
    patch: "应用补丁",
    apply_patch: "应用补丁",
    bash: "运行命令",
    shell: "运行命令",
    grep: "搜索内容",
    glob: "查找文件",
    list: "列出目录",
    ls: "列出目录",
    webfetch: "抓取网页",
    websearch: "搜索网络",
    search: "搜索",
    task: "子任务",
    todowrite: "更新待办",
    todoread: "读取待办",
    question: "提问",
    memory_recall: "回忆记忆",
    memory_save_fact: "保存记忆",
    memory_update_working_memory: "更新工作记忆",
    rag_search_knowledge: "检索知识库",
    rag_ingest_path: "导入知识库",
    rag_list_documents: "列出知识库",
    network_collaborate: "多智能体协作",
  };
  return map[key] ?? name;
}

// ---------------------------------------------------------------------------
// Todo list
// ---------------------------------------------------------------------------

interface TodoItem {
  id: string;
  content: string;
  status: "pending" | "in_progress" | "completed" | "cancelled";
  priority?: string;
}

function tryParseJson(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (!trimmed.startsWith("[") && !trimmed.startsWith("{")) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    return undefined;
  }
}

function normalizeTodos(raw: unknown): TodoItem[] | null {
  const parsed = tryParseJson(raw);
  const list = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && Array.isArray((parsed as { todos?: unknown }).todos)
      ? (parsed as { todos: unknown[] }).todos
      : null;
  if (!list) return null;
  return list
    .filter((item): item is Record<string, unknown> => !!item && typeof item === "object")
    .map((item, index) => {
      const status = String(item.status ?? "pending").toLowerCase();
      return {
        id: String(item.id ?? index),
        content: String(item.content ?? item.title ?? item.text ?? ""),
        status: (["pending", "in_progress", "completed", "cancelled"].includes(status)
          ? status
          : status === "done"
            ? "completed"
            : "pending") as TodoItem["status"],
        ...(item.priority ? { priority: String(item.priority) } : {}),
      };
    })
    .filter((item) => item.content.trim().length > 0);
}

export function extractTodos(part: ToolPart): TodoItem[] | null {
  return normalizeTodos(part.args) ?? normalizeTodos(part.result);
}

function TodoStatusIcon({ status }: { status: TodoItem["status"] }) {
  if (status === "completed") {
    return (
      <span className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-sage text-canvas">
        <CheckIcon className="h-2.5 w-2.5" />
      </span>
    );
  }
  if (status === "in_progress") {
    return (
      <span className="relative flex h-4 w-4 shrink-0 items-center justify-center rounded-full border-2 border-terracotta">
        <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-terracotta" />
      </span>
    );
  }
  if (status === "cancelled") {
    return (
      <span className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full border border-border-strong text-ink-dim">
        <XIcon className="h-2.5 w-2.5" />
      </span>
    );
  }
  return <span className="h-4 w-4 shrink-0 rounded-full border-[1.5px] border-border-strong" />;
}

export function TodoCard({ part }: { part: ToolPart }) {
  const todos = extractTodos(part);
  const [open, setOpen] = useState(true);
  if (!todos || todos.length === 0) return null;

  const done = todos.filter((t) => t.status === "completed").length;
  const active = todos.find((t) => t.status === "in_progress");
  const pct = Math.round((done / todos.length) * 100);

  return (
    <div className="mb-3 overflow-hidden rounded-xl border border-border bg-surface/70">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="flex w-full items-center gap-2.5 px-3.5 py-2 text-left cursor-pointer hover:bg-surface-hover/50"
      >
        <ChevronIcon
          className={cn("h-3 w-3 shrink-0 text-ink-dim transition-transform", open && "rotate-90")}
        />
        <span className="text-[13px] font-medium text-ink">任务清单</span>
        <span className="font-mono text-[11px] text-ink-dim">
          {done}/{todos.length}
        </span>
        {!open && active && (
          <span className="min-w-0 truncate text-xs text-ink-muted">· {active.content}</span>
        )}
        <span className="ml-auto h-1 w-20 shrink-0 overflow-hidden rounded-full bg-surface-active">
          <span
            className="block h-full rounded-full bg-sage transition-[width] duration-500"
            style={{ width: `${pct}%` }}
          />
        </span>
      </button>
      {open && (
        <ul className="space-y-1.5 border-t border-border/60 px-3.5 py-2.5">
          {todos.map((todo) => (
            <li key={todo.id} className="flex items-start gap-2.5 text-[13.5px] leading-snug">
              <span className="mt-[1px]">
                <TodoStatusIcon status={todo.status} />
              </span>
              <span
                className={cn(
                  "min-w-0 flex-1",
                  todo.status === "completed" && "text-ink-dim line-through decoration-ink-dim/50",
                  todo.status === "cancelled" && "text-ink-dim line-through",
                  todo.status === "in_progress" && "font-medium text-ink",
                  todo.status === "pending" && "text-ink-muted",
                )}
              >
                {todo.content}
              </span>
              {todo.priority === "high" && todo.status !== "completed" && (
                <span className="shrink-0 rounded bg-crimson/10 px-1.5 py-px font-mono text-[10px] text-crimson">
                  高
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Question
// ---------------------------------------------------------------------------

interface QuestionOption {
  label: string;
  description?: string;
}

interface QuestionItem {
  header?: string;
  question: string;
  options: QuestionOption[];
  multiple?: boolean;
}

function extractQuestions(args: Record<string, unknown>): QuestionItem[] {
  const raw = Array.isArray(args.questions)
    ? args.questions
    : typeof args.question === "string"
      ? [args]
      : [];
  return raw
    .filter((q): q is Record<string, unknown> => !!q && typeof q === "object")
    .map((q) => ({
      ...(typeof q.header === "string" ? { header: q.header } : {}),
      question: String(q.question ?? q.text ?? ""),
      multiple: Boolean(q.multiple ?? q.multiSelect),
      options: (Array.isArray(q.options) ? q.options : [])
        .map((o): QuestionOption | null =>
          typeof o === "string"
            ? { label: o }
            : o && typeof o === "object"
              ? {
                  label: String((o as Record<string, unknown>).label ?? ""),
                  ...(typeof (o as Record<string, unknown>).description === "string"
                    ? { description: String((o as Record<string, unknown>).description) }
                    : {}),
                }
              : null,
        )
        .filter((o): o is QuestionOption => !!o && o.label.length > 0),
    }))
    .filter((q) => q.question.trim().length > 0);
}

function resultText(result: unknown): string {
  if (typeof result === "string") return result;
  if (result === undefined || result === null) return "";
  try {
    return JSON.stringify(result);
  } catch {
    return String(result);
  }
}

export function QuestionCard({ part }: { part: ToolPart }) {
  const questions = extractQuestions(part.args);
  const answered = part.status === "success";
  const answer = resultText(part.result);
  if (questions.length === 0) return null;

  return (
    <div
      className={cn(
        "mb-3 overflow-hidden rounded-xl border",
        part.status === "running"
          ? "border-terracotta/45 bg-terracotta/[0.04]"
          : part.status === "error"
            ? "border-crimson/35 bg-crimson/[0.04]"
            : "border-border bg-surface/70",
      )}
    >
      <div className="flex items-center gap-2 px-3.5 pt-2.5 text-[11px] font-medium uppercase tracking-wide text-ink-dim">
        <span
          className={cn(
            "h-1.5 w-1.5 rounded-full",
            part.status === "running"
              ? "animate-pulse bg-terracotta"
              : part.status === "error"
                ? "bg-crimson"
                : "bg-sage",
          )}
        />
        {part.status === "running"
          ? "等待你的回答"
          : part.status === "error"
            ? "提问已取消"
            : "已回答"}
      </div>
      <div className="space-y-3 px-3.5 pt-1.5 pb-3">
        {questions.map((q, qi) => (
          <div key={qi}>
            {q.header && (
              <div className="mb-0.5 text-[11px] font-semibold text-terracotta">{q.header}</div>
            )}
            <div className="text-[14px] font-medium leading-snug text-ink">{q.question}</div>
            {q.options.length > 0 && (
              <div className="mt-2 flex flex-wrap gap-1.5">
                {q.options.map((opt) => {
                  const chosen = answered && answer.includes(opt.label);
                  return (
                    <span
                      key={opt.label}
                      title={opt.description}
                      className={cn(
                        "inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 text-xs",
                        chosen
                          ? "border-sage/50 bg-sage/12 font-medium text-sage"
                          : answered
                            ? "border-border text-ink-dim"
                            : "border-border bg-surface text-ink-muted",
                      )}
                    >
                      {chosen && <CheckIcon className="h-3 w-3" />}
                      {opt.label}
                    </span>
                  );
                })}
              </div>
            )}
          </div>
        ))}
        {part.status === "running" && (
          <div className="text-xs text-ink-dim">请在下方弹出的表单中作答，回答后将继续执行。</div>
        )}
        {answered && answer && !questions.some((q) => q.options.some((o) => answer.includes(o.label))) && (
          <div className="rounded-lg bg-canvas/70 px-2.5 py-1.5 text-xs leading-relaxed text-ink-muted">
            {answer}
          </div>
        )}
      </div>
    </div>
  );
}
