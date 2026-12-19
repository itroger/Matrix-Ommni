import type { FormRequest } from "@matrix-agent/shared-types";
import type { SSEEventBus } from "../bus/sse-bus.ts";

export type QuestionAnswer = Record<string, string | number | boolean | string[]>;

export interface AskQuestionInput {
  sessionId: string;
  title: string;
  fields: FormRequest["fields"];
  /** Cancels the wait when the owning turn is aborted. */
  signal?: AbortSignal;
  timeoutMs?: number;
}

export type AskQuestionResult = { answered: false } | { answered: true; answer: QuestionAnswer };

export const QUESTION_PREFIX = "question-";

function validAnswer(fields: FormRequest["fields"], answer: QuestionAnswer): boolean {
  return (
    Object.keys(answer).length === fields.length &&
    fields.every((field) => {
      const value = answer[field.key];
      const allowed = (item: string) =>
        item.trim().length > 0 &&
        (!field.options?.length || field.options.some((option) => option.value === item));
      return field.type === "multiselect"
        ? Array.isArray(value) &&
            value.length > 0 &&
            new Set(value).size === value.length &&
            value.every(allowed)
        : typeof value === "string" && allowed(value);
    })
  );
}

interface PendingQuestion {
  form: FormRequest;
  answer: (answer: QuestionAnswer) => void;
  cancel: () => void;
}

/** Long enough for a user to read a multi-question card, bounded so stale waits expire. */
const DEFAULT_QUESTION_TIMEOUT_MS = 10 * 60_000;

/**
 * Bridges live Matrix form cards to an already suspended Mastra run.
 * Only the session's pending UI request and its reply are held here.
 */
export class QuestionGate {
  private readonly pending = new Map<string, PendingQuestion>();

  constructor(
    private readonly bus: SSEEventBus,
    private readonly defaultTimeoutMs = DEFAULT_QUESTION_TIMEOUT_MS,
  ) {}

  ask(input: AskQuestionInput): Promise<AskQuestionResult> {
    if (input.signal?.aborted) return Promise.resolve({ answered: false });

    const form: FormRequest = {
      id: `${QUESTION_PREFIX}${crypto.randomUUID()}`,
      sessionId: input.sessionId,
      title: input.title,
      fields: input.fields,
    };
    const timeoutMs = input.timeoutMs ?? this.defaultTimeoutMs;

    let timer: ReturnType<typeof setTimeout> | undefined;
    let detachAbort: (() => void) | undefined;

    const promise = new Promise<AskQuestionResult>((resolve) => {
      let settled = false;

      const settle = (result: AskQuestionResult, status?: "answered" | "cancelled") => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        detachAbort?.();
        this.pending.delete(form.id);
        if (status) {
          this.bus.emit(input.sessionId, "form.resolved", { formId: form.id, status });
        }
        resolve(result);
      };

      const answer = (value: QuestionAnswer) =>
        settle({ answered: true, answer: value }, "answered");
      const cancel = () => settle({ answered: false }, "cancelled");

      timer = setTimeout(cancel, timeoutMs);
      const onAbort = () => cancel();
      detachAbort = () => input.signal?.removeEventListener("abort", onAbort);

      this.pending.set(form.id, { form, answer, cancel });

      if (input.signal) {
        if (input.signal.aborted) queueMicrotask(onAbort);
        else input.signal.addEventListener("abort", onAbort, { once: true });
      }
    });

    this.bus.emit(input.sessionId, "form.requested", { form });
    return promise;
  }

  reply(sessionId: string, formId: string, answer: QuestionAnswer): boolean | "invalid" {
    const pending = this.pending.get(formId);
    if (!pending || pending.form.sessionId !== sessionId) return false;
    if (!validAnswer(pending.form.fields, answer)) return "invalid";
    pending.answer(answer);
    return true;
  }

  cancel(sessionId: string, formId: string): boolean {
    const pending = this.pending.get(formId);
    if (!pending || pending.form.sessionId !== sessionId) return false;
    pending.cancel();
    return true;
  }

  listForms(sessionId: string): FormRequest[] {
    return Array.from(this.pending.values())
      .filter((pending) => pending.form.sessionId === sessionId)
      .map((pending) => pending.form);
  }

  /** Cancels pending questions when their owning session is deleted. */
  forgetSession(sessionId: string): void {
    for (const pending of Array.from(this.pending.values())) {
      if (pending.form.sessionId === sessionId) pending.cancel();
    }
  }
}
