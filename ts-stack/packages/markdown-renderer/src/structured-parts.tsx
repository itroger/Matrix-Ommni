import type { TranscriptPart } from "@matrix-agent/shared-types";
import { useState } from "react";
import { cn } from "./components.tsx";
import { ChatIcon, CheckIcon, ChevronIcon, XIcon } from "./icons.tsx";
import { answerAtoms, resultText } from "./question-answers.ts";
import { InlineMarkdown } from "./streamdown.tsx";

/** Minimal tool shape shared by persisted parts and live tool calls. */
type ToolPart = Pick<Extract<TranscriptPart, { kind: "tool" }>, "args" | "result" | "status">;

// ---------------------------------------------------------------------------
// Tool classification
// ---------------------------------------------------------------------------

const TODO_TOOLS = new Set(["todowrite", "todoread"]);
const QUESTION_TOOLS = new Set(["question"]);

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
    updateworkingmemory: "更新工作记忆",
    rag_search_knowledge: "检索知识库",
    rag_ingest_path: "导入知识库",
    rag_list_documents: "列出知识库",
    network_collaborate: "多智能体协作",
    "image.generate": "生成图片",
    "image.edit": "编辑图片",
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

function normalizeTodos(raw: unknown, wrapper: "todos" | "array"): TodoItem[] | null {
  const parsed = tryParseJson(raw);
  const list =
    wrapper === "todos"
      ? parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as { todos?: unknown }).todos
        : null
      : parsed;
  if (!Array.isArray(list)) return null;
  return list
    .filter((item): item is Record<string, unknown> => !!item && typeof item === "object")
    .map((item, index) => {
      const status = String(item.status ?? "pending").toLowerCase();
      return {
        id: String(item.id ?? index),
        content: String(item.content ?? ""),
        status: (["pending", "in_progress", "completed", "cancelled"].includes(status)
          ? status
          : "pending") as TodoItem["status"],
        ...(item.priority ? { priority: String(item.priority) } : {}),
      };
    })
    .filter((item) => item.content.trim().length > 0);
}

export function extractTodos(part: ToolPart): TodoItem[] | null {
  // OpenCode's `todowrite` takes `{ todos: [...] }` and returns the final array.
  return normalizeTodos(part.args, "todos") ?? normalizeTodos(part.result, "array");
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
    <div className="mb-3 overflow-hidden rounded-2xl border border-border bg-surface/75">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="flex w-full items-center gap-2.5 px-4 py-2.5 text-left cursor-pointer hover:bg-surface-hover/50"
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
        <ul className="space-y-1.5 border-t border-border/60 px-4 py-3">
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
  const raw = Array.isArray(args.questions) ? args.questions : [];
  return raw
    .filter((q): q is Record<string, unknown> => !!q && typeof q === "object")
    .map((q) => ({
      ...(typeof q.header === "string" ? { header: q.header } : {}),
      question: String(q.question ?? ""),
      multiple: Boolean(q.multiple),
      options: (Array.isArray(q.options) ? q.options : [])
        .map((o): QuestionOption | null =>
          o && typeof o === "object"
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

function QuestionStatusIcon({ selected, multiple }: { selected: boolean; multiple: boolean }) {
  return (
    <span
      className={cn(
        "mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center border transition-colors",
        multiple ? "rounded-[5px]" : "rounded-full",
        // Mirrors the answerable card's selection mark, just read-only now.
        selected ? "border-terracotta bg-terracotta text-terracotta-fg" : "border-border-strong",
      )}
    >
      {selected && <CheckIcon className="h-2.5 w-2.5" />}
    </span>
  );
}

function keyQuestions(questions: QuestionItem[]): Array<{ key: string; item: QuestionItem }> {
  const seen = new Map<string, number>();
  return questions.map((item) => {
    const base = JSON.stringify([item.header ?? "", item.question]);
    const occurrence = (seen.get(base) ?? 0) + 1;
    seen.set(base, occurrence);
    return { key: JSON.stringify([item.header ?? "", item.question, occurrence]), item };
  });
}

export function QuestionCard({ part }: { part: ToolPart }) {
  const [open, setOpen] = useState(true);
  const questions = extractQuestions(part.args);
  const answered = part.status === "success";
  const answer = resultText(part.result);
  const atoms = answerAtoms(part.result);
  if (questions.length === 0) return null;

  const keyedQuestions = keyQuestions(questions);
  const running = part.status === "running";
  const failed = part.status === "error";
  const title = running ? "等待你的回答" : failed ? "提问已取消" : "提问与回答";
  // JSON-shaped answers (e.g. {"answers":{...}}) read better as joined labels
  // than as raw serialized JSON.
  const trimmedAnswer = answer.trim();
  const chosenLabels = questions.flatMap((q) =>
    q.options.filter((o) => atoms.has(o.label)).map((o) => o.label),
  );
  const anyOptionMatched = chosenLabels.length > 0;
  const freeAnswer =
    answered && !anyOptionMatched && trimmedAnswer
      ? (trimmedAnswer.startsWith("{") || trimmedAnswer.startsWith("[")) && atoms.size > 0
        ? [...atoms].join("、")
        : answer
      : "";
  // Collapsed summary keeps the picked answers visible without expanding.
  const collapsedSummary = failed
    ? ""
    : chosenLabels.length > 0
      ? `已选：${chosenLabels.join("、")}`
      : freeAnswer
        ? `已答：${freeAnswer}`
        : "";

  return (
    <div
      className={cn(
        "mb-3 overflow-hidden rounded-2xl border",
        running
          ? "border-terracotta/40 bg-terracotta/[0.035]"
          : failed
            ? "border-crimson/35 bg-crimson/[0.04]"
            : "border-border bg-surface/75",
      )}
    >
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className={cn(
          "flex w-full items-center gap-2.5 px-4 py-2.5 text-left cursor-pointer transition-colors hover:bg-surface-hover/40",
          open && "border-b border-border/60",
        )}
      >
        <ChevronIcon
          className={cn(
            "h-3 w-3 shrink-0 text-ink-dim transition-transform duration-150",
            open && "rotate-90",
          )}
        />
        <span
          className={cn(
            "flex h-6 w-6 shrink-0 items-center justify-center rounded-lg",
            running ? "bg-terracotta/15 text-terracotta" : "bg-surface-active text-ink-muted",
          )}
        >
          <ChatIcon className="h-3.5 w-3.5" />
        </span>
        <span className="text-[13px] font-semibold text-ink">{title}</span>
        {questions.length > 1 && (
          <span className="rounded-full bg-surface-active/80 px-2 py-0.5 font-mono text-[10px] text-ink-dim">
            {questions.length} 个问题
          </span>
        )}
        <span className="ml-auto flex shrink-0 items-center gap-1.5 text-[11px] text-ink-dim">
          <span
            className={cn(
              "h-1.5 w-1.5 rounded-full",
              running ? "animate-pulse bg-terracotta" : failed ? "bg-crimson" : "bg-sage",
            )}
          />
          {running ? "待作答" : failed ? "已取消" : "已完成"}
        </span>
      </button>

      {!open && collapsedSummary && (
        <div className="line-clamp-1 px-4 pb-2.5 pl-9 text-xs leading-5 text-ink-dim">
          <InlineMarkdown text={collapsedSummary} />
        </div>
      )}

      {open && (
        <div className="space-y-4 px-4 py-3.5">
          {keyedQuestions.map(({ key, item: q }, qi) => (
            <div key={key} className={cn(qi > 0 && "border-t border-border/50 pt-3.5")}>
              <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                {q.header && (
                  <InlineMarkdown
                    text={q.header}
                    className="text-[11px] font-semibold uppercase tracking-wide text-terracotta"
                  />
                )}
                {q.multiple && <span className="text-[11px] text-ink-dim">可多选</span>}
              </div>
              <InlineMarkdown
                text={q.question}
                block
                className="mt-0.5 text-[14.5px] font-medium leading-6 text-ink"
              />

              {q.options.length > 0 && (
                <ul className="mt-2.5 space-y-1.5">
                  {q.options.map((opt) => {
                    const chosen = answered && atoms.has(opt.label);
                    return (
                      <li
                        key={opt.label}
                        className={cn(
                          "flex items-start gap-2.5 rounded-xl border px-3 py-2 transition-colors",
                          // Same selected look as the answerable card, read-only.
                          chosen
                            ? "border-terracotta/55 bg-terracotta/[0.07]"
                            : "border-border/70 bg-surface/60",
                          answered && !chosen && "opacity-55",
                        )}
                      >
                        <QuestionStatusIcon selected={chosen} multiple={Boolean(q.multiple)} />
                        <div className="min-w-0 flex-1">
                          <InlineMarkdown
                            text={opt.label}
                            block
                            className={cn(
                              "text-[13px] leading-5",
                              chosen ? "font-medium text-ink" : "text-ink-muted",
                            )}
                          />
                          {opt.description && (
                            <InlineMarkdown
                              text={opt.description}
                              block
                              className="mt-0.5 text-xs leading-5 text-ink-dim"
                            />
                          )}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          ))}

          {running && (
            <div className="rounded-xl border border-dashed border-terracotta/35 bg-terracotta/[0.04] px-3 py-2 text-xs leading-5 text-ink-muted">
              该提问尚未作答。若下方没有作答卡片，刷新页面即可恢复作答。
            </div>
          )}
          {freeAnswer && (
            <div className="rounded-xl bg-canvas/80 px-3 py-2 text-xs leading-relaxed text-ink-muted">
              <span className="mr-1.5 font-medium text-ink-dim">回答</span>
              {freeAnswer}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
