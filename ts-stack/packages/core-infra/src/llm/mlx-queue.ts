import { AsyncLocalStorage } from "node:async_hooks";

export type QueuePriority = "high" | "normal" | "low";

const PRIORITY_WEIGHT: Record<QueuePriority, number> = {
  high: 0,
  normal: 1,
  low: 2,
};

interface QueuedTask<T> {
  id: string;
  label: string;
  priority: QueuePriority;
  enqueuedAt: number;
  signal?: AbortSignal;
  detachAbort?: () => void;
  fn: () => Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
}

export interface MLXQueueSnapshot {
  running: boolean;
  activeLabel: string | null;
  pendingCount: number;
  completedCount: number;
}

/**
 * Serial execution lock for Apple Silicon `mlx_lm.server`.
 * Prevents concurrent local LLM inferences from thrashing or OOMing unified memory.
 * Interactive turns (chat/code) use priority="high"; background memory summarization uses "low".
 */
export class MLXSerialQueue {
  private readonly queue: Array<QueuedTask<unknown>> = [];
  private readonly activeContext = new AsyncLocalStorage<string>();
  private activeTask: QueuedTask<unknown> | null = null;
  private completedCount = 0;

  enqueue<T>(
    label: string,
    fn: () => Promise<T>,
    options?: { priority?: QueuePriority; signal?: AbortSignal },
  ): Promise<T> {
    const priority = options?.priority ?? "normal";
    const signal = options?.signal;

    if (signal?.aborted) {
      return Promise.reject(new Error(`MLX task "${label}" aborted before enqueue`));
    }

    // Re-entrant check: allow nested local MLX tool calls (e.g. Chat -> Workflow/Network)
    // inside the currently active lock holder without deadlocking.
    if (this.activeTask !== null && this.activeContext.getStore() === this.activeTask.id) {
      return fn();
    }

    return new Promise<T>((resolve, reject) => {
      const task: QueuedTask<T> = {
        id: crypto.randomUUID(),
        label,
        priority,
        enqueuedAt: Date.now(),
        signal,
        fn,
        resolve,
        reject,
      };

      if (signal) {
        const onAbort = () => {
          const idx = this.queue.findIndex((item) => item.id === task.id);
          if (idx !== -1) {
            this.queue.splice(idx, 1);
            reject(new Error(`MLX task "${label}" aborted while queued`));
          }
        };
        signal.addEventListener("abort", onAbort, { once: true });
        task.detachAbort = () => signal.removeEventListener("abort", onAbort);
      }

      // Insert maintaining priority order (FIFO within same priority)
      const insertIdx = this.queue.findIndex(
        (existing) => PRIORITY_WEIGHT[existing.priority] > PRIORITY_WEIGHT[priority],
      );
      if (insertIdx === -1) {
        this.queue.push(task as QueuedTask<unknown>);
      } else {
        this.queue.splice(insertIdx, 0, task as QueuedTask<unknown>);
      }

      void this.drain();
    });
  }

  snapshot(): MLXQueueSnapshot {
    return {
      running: this.activeTask !== null,
      activeLabel: this.activeTask?.label ?? null,
      pendingCount: this.queue.length,
      completedCount: this.completedCount,
    };
  }

  private async drain(): Promise<void> {
    if (this.activeTask !== null) return;
    const next = this.queue.shift();
    if (!next) return;
    next.detachAbort?.();
    next.detachAbort = undefined;

    if (next.signal?.aborted) {
      next.reject(new Error(`MLX task "${next.label}" aborted before start`));
      void this.drain();
      return;
    }

    this.activeTask = next;
    try {
      const result = await this.activeContext.run(next.id, () => next.fn());
      this.completedCount += 1;
      next.resolve(result);
    } catch (err) {
      next.reject(err);
    } finally {
      this.activeTask = null;
      void this.drain();
    }
  }
}
