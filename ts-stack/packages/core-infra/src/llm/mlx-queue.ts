import { AsyncLocalStorage } from "node:async_hooks";
import { totalmem } from "node:os";

/**
 * Priority tiers for local Apple Silicon MLX workloads.
 *
 * Legacy 3-tier names (`high`, `normal`, `low`) remain supported and map onto
 * the 6-tier hardware scheduling order:
 * 1. `interactive-chat` (`high`)
 * 2. `interactive-code`
 * 3. `interactive-image`
 * 4. `interactive-embed` (`normal`)
 * 5. `background-memory`
 * 6. `background-evals` (`low`)
 */
export type QueuePriority =
  | "interactive-chat"
  | "interactive-code"
  | "interactive-image"
  | "interactive-embed"
  | "background-memory"
  | "background-evals"
  | "high"
  | "normal"
  | "low";

export type MlxWorkloadKind = "llm" | "vlm" | "imagegen" | "embedding";

const PRIORITY_WEIGHT: Record<QueuePriority, number> = {
  "interactive-chat": 0,
  high: 0,
  "interactive-code": 1,
  "interactive-image": 2,
  "interactive-embed": 3,
  normal: 3,
  "background-memory": 4,
  "background-evals": 5,
  low: 5,
};

export const DEFAULT_WORKLOAD_MEMORY_MB: Record<MlxWorkloadKind, number> = {
  llm: 8_192,
  vlm: 6_800,
  imagegen: 16_384,
  embedding: 2_048,
};

export class MLXQueueTimeoutError extends Error {
  readonly code = "MLX_QUEUE_TIMEOUT";
  readonly label: string;
  readonly waitedMs: number;

  constructor(label: string, waitedMs: number) {
    super(`MLX task "${label}" timed out after waiting ${waitedMs}ms in queue`);
    this.name = "MLXQueueTimeoutError";
    this.label = label;
    this.waitedMs = waitedMs;
  }
}

export interface MLXSerialQueueOptions {
  /** Unified memory budget in MB (defaults to 75% of host physical RAM). */
  memoryBudgetMb?: number;
  /** Default max wait time in queue before rejecting with MLXQueueTimeoutError (0 = disabled). */
  defaultQueueTimeoutMs?: number;
  /** Wait duration before low-priority tasks start aging upward to prevent starvation. */
  agingThresholdMs?: number;
  /** Interval per priority-level boost once past `agingThresholdMs`. */
  agingStepMs?: number;
  /**
   * Minimum spacing between consecutive `background-evals` starts. When only
   * background evals are pending, the queue still runs them, but never in a
   * tight burst that starves unified memory / thermal headroom. 0 disables.
   */
  backgroundEvalsMinIntervalMs?: number;
}

export interface MLXEnqueueOptions {
  priority?: QueuePriority;
  workload?: MlxWorkloadKind;
  estimatedMemoryMb?: number;
  queueTimeoutMs?: number;
  signal?: AbortSignal;
}

interface QueuedTask<T> {
  id: string;
  label: string;
  priority: QueuePriority;
  workload: MlxWorkloadKind;
  estimatedMemoryMb: number;
  enqueuedAt: number;
  signal?: AbortSignal;
  detachAbort?: () => void;
  timeoutTimer?: ReturnType<typeof setTimeout>;
  settled: boolean;
  fn: () => Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
}

export interface MLXQueueSnapshot {
  running: boolean;
  activeLabel: string | null;
  activeWorkload: MlxWorkloadKind | null;
  activePriority: QueuePriority | null;
  activeStartedAt: number | null;
  activeElapsedMs: number;
  pendingCount: number;
  pendingByPriority: Record<string, number>;
  pendingByWorkload: Record<string, number>;
  completedCount: number;
  timedOutCount: number;
  abortedCount: number;
  throttledCount: number;
  averageWaitMs: number;
  maxWaitMs: number;
  memoryBudgetMb: number;
  estimatedActiveMemoryMb: number;
  backgroundEvalsMinIntervalMs: number;
  lastBackgroundEvalStartedAt: number | null;
}

/**
 * Local Apple Silicon unified-memory resource controller for MLX workloads
 * (MLX Swift text/VLM/embeddings and the Python `mlx-imagegen` service).
 *
 * Strictly manages local hardware mutual exclusion, priority ordering,
 * starvation aging, queue timeouts, cancellation, and observability — never
 * blocks cloud inference and never acts as a general Agent Runtime.
 */
export class MLXSerialQueue {
  private readonly queue: Array<QueuedTask<unknown>> = [];
  private readonly activeContext = new AsyncLocalStorage<string>();
  private activeTask: QueuedTask<unknown> | null = null;
  private activeStartedAt: number | null = null;

  prepareWorkload?: (kind: MlxWorkloadKind, budgetMb: number, requestedMb: number) => Promise<void>;
  private readonly memoryBudgetMb: number;
  private readonly defaultQueueTimeoutMs: number;
  private readonly agingThresholdMs: number;
  private readonly agingStepMs: number;
  private readonly backgroundEvalsMinIntervalMs: number;
  private backgroundThrottleTimer: ReturnType<typeof setTimeout> | undefined;
  private lastBackgroundEvalStartedAt: number | null = null;

  private completedCount = 0;
  private timedOutCount = 0;
  private abortedCount = 0;
  private throttledCount = 0;
  private startedCount = 0;
  private totalWaitMs = 0;
  private maxWaitMs = 0;

  constructor(options?: MLXSerialQueueOptions) {
    const hostRamMb = Math.round(totalmem() / (1024 * 1024));
    this.memoryBudgetMb = options?.memoryBudgetMb ?? Math.max(4_096, Math.round(hostRamMb * 0.75));
    this.defaultQueueTimeoutMs = options?.defaultQueueTimeoutMs ?? 120_000;
    this.agingThresholdMs = options?.agingThresholdMs ?? 30_000;
    this.agingStepMs = Math.max(1, options?.agingStepMs ?? 15_000);
    this.backgroundEvalsMinIntervalMs = Math.max(0, options?.backgroundEvalsMinIntervalMs ?? 0);
  }

  private isBackgroundEvalPriority(priority: QueuePriority): boolean {
    return priority === "background-evals" || priority === "low";
  }

  enqueue<T>(label: string, fn: () => Promise<T>, options?: MLXEnqueueOptions): Promise<T> {
    const priority: QueuePriority = options?.priority ?? "interactive-chat";
    const workload: MlxWorkloadKind = options?.workload ?? "llm";
    const estimatedMemoryMb = options?.estimatedMemoryMb ?? DEFAULT_WORKLOAD_MEMORY_MB[workload];
    const queueTimeoutMs = options?.queueTimeoutMs ?? this.defaultQueueTimeoutMs;
    const signal = options?.signal;

    if (signal?.aborted) {
      this.abortedCount += 1;
      return Promise.reject(
        signal.reason instanceof Error
          ? signal.reason
          : new Error(`MLX task "${label}" aborted before enqueue`),
      );
    }

    // Re-entrant check: allow nested local MLX calls (e.g. Chat -> image.generate
    // or Chat -> Workflow/Network) inside the currently active lock holder
    // without deadlocking.
    if (this.activeTask !== null && this.activeContext.getStore() === this.activeTask.id) {
      return fn();
    }

    return new Promise<T>((resolve, reject) => {
      const task: QueuedTask<T> = {
        id: crypto.randomUUID(),
        label,
        priority,
        workload,
        estimatedMemoryMb,
        enqueuedAt: Date.now(),
        signal,
        settled: false,
        fn,
        resolve,
        reject,
      };

      const cleanupTaskHandles = () => {
        task.detachAbort?.();
        task.detachAbort = undefined;
        if (task.timeoutTimer !== undefined) {
          clearTimeout(task.timeoutTimer);
          task.timeoutTimer = undefined;
        }
      };

      if (signal) {
        const onAbort = () => {
          if (task.settled) return;
          const idx = this.queue.findIndex((item) => item.id === task.id);
          if (idx !== -1) {
            this.queue.splice(idx, 1);
            cleanupTaskHandles();
            task.settled = true;
            this.abortedCount += 1;
            reject(new Error(`MLX task "${label}" aborted while queued`));
            return;
          }
          if (this.activeTask?.id === task.id) {
            // Reject the caller promptly while keeping the hardware slot held
            // until the running task actually settles (no GPU overlap).
            cleanupTaskHandles();
            task.settled = true;
            this.abortedCount += 1;
            reject(new Error(`MLX task "${label}" aborted while running`));
          }
        };
        signal.addEventListener("abort", onAbort, { once: true });
        task.detachAbort = () => signal.removeEventListener("abort", onAbort);
      }

      if (queueTimeoutMs > 0) {
        task.timeoutTimer = setTimeout(() => {
          const idx = this.queue.findIndex((item) => item.id === task.id);
          if (idx !== -1) {
            this.queue.splice(idx, 1);
            cleanupTaskHandles();
            task.settled = true;
            this.timedOutCount += 1;
            const waitedMs = Date.now() - task.enqueuedAt;
            reject(new MLXQueueTimeoutError(label, waitedMs));
          }
        }, queueTimeoutMs);
        // Do not keep the process alive solely for a queue timeout timer.
        if (typeof task.timeoutTimer.unref === "function") {
          task.timeoutTimer.unref();
        }
      }

      this.queue.push(task as QueuedTask<unknown>);
      void this.drain();
    });
  }

  snapshot(): MLXQueueSnapshot {
    const pendingByPriority: Record<string, number> = {};
    const pendingByWorkload: Record<string, number> = {};
    for (const item of this.queue) {
      pendingByPriority[item.priority] = (pendingByPriority[item.priority] ?? 0) + 1;
      pendingByWorkload[item.workload] = (pendingByWorkload[item.workload] ?? 0) + 1;
    }
    return {
      running: this.activeTask !== null,
      activeLabel: this.activeTask?.label ?? null,
      activeWorkload: this.activeTask?.workload ?? null,
      activePriority: this.activeTask?.priority ?? null,
      activeStartedAt: this.activeStartedAt,
      activeElapsedMs:
        this.activeStartedAt !== null ? Math.max(0, Date.now() - this.activeStartedAt) : 0,
      pendingCount: this.queue.length,
      pendingByPriority,
      pendingByWorkload,
      completedCount: this.completedCount,
      timedOutCount: this.timedOutCount,
      abortedCount: this.abortedCount,
      throttledCount: this.throttledCount,
      averageWaitMs: this.startedCount > 0 ? Math.round(this.totalWaitMs / this.startedCount) : 0,
      maxWaitMs: this.maxWaitMs,
      memoryBudgetMb: this.memoryBudgetMb,
      estimatedActiveMemoryMb: this.activeTask?.estimatedMemoryMb ?? 0,
      backgroundEvalsMinIntervalMs: this.backgroundEvalsMinIntervalMs,
      lastBackgroundEvalStartedAt: this.lastBackgroundEvalStartedAt,
    };
  }

  private effectivePriorityWeight(task: QueuedTask<unknown>, now: number): number {
    const base = PRIORITY_WEIGHT[task.priority];
    if (base === 0 || this.agingThresholdMs <= 0) return base;
    const waitedMs = now - task.enqueuedAt;
    if (waitedMs < this.agingThresholdMs) return base;
    const boost = 1 + Math.floor((waitedMs - this.agingThresholdMs) / this.agingStepMs);
    return Math.max(0, base - boost);
  }

  private popNextTask(): QueuedTask<unknown> | undefined {
    if (this.queue.length === 0) return undefined;
    const now = Date.now();
    let bestIdx = 0;
    let bestWeight = this.effectivePriorityWeight(this.queue[0]!, now);

    for (let i = 1; i < this.queue.length; i++) {
      const candidate = this.queue[i]!;
      const weight = this.effectivePriorityWeight(candidate, now);
      if (
        weight < bestWeight ||
        (weight === bestWeight && candidate.enqueuedAt < this.queue[bestIdx]!.enqueuedAt)
      ) {
        bestIdx = i;
        bestWeight = weight;
      }
    }

    const [selected] = this.queue.splice(bestIdx, 1);
    return selected;
  }

  private async drain(): Promise<void> {
    if (this.activeTask !== null) return;
    const next = this.popNextTask();
    if (!next) return;

    // Background evals yield thermal/memory headroom by spacing consecutive
    // starts of the lowest-priority tier without starving when idle.
    if (
      this.backgroundEvalsMinIntervalMs > 0 &&
      this.isBackgroundEvalPriority(next.priority) &&
      this.lastBackgroundEvalStartedAt !== null
    ) {
      const elapsed = Date.now() - this.lastBackgroundEvalStartedAt;
      if (elapsed < this.backgroundEvalsMinIntervalMs) {
        // Put the selected task back at the front of its priority position.
        this.queue.unshift(next as QueuedTask<unknown>);
        if (this.backgroundThrottleTimer === undefined) {
          this.throttledCount += 1;
          this.backgroundThrottleTimer = setTimeout(() => {
            this.backgroundThrottleTimer = undefined;
            void this.drain();
          }, this.backgroundEvalsMinIntervalMs - elapsed);
          if (typeof this.backgroundThrottleTimer.unref === "function") {
            this.backgroundThrottleTimer.unref();
          }
        }
        return;
      }
    }
    if (this.backgroundThrottleTimer !== undefined) {
      clearTimeout(this.backgroundThrottleTimer);
      this.backgroundThrottleTimer = undefined;
    }

    if (next.timeoutTimer !== undefined) {
      clearTimeout(next.timeoutTimer);
      next.timeoutTimer = undefined;
    }

    if (next.signal?.aborted) {
      next.detachAbort?.();
      next.detachAbort = undefined;
      this.abortedCount += 1;
      next.settled = true;
      next.reject(new Error(`MLX task "${next.label}" aborted before start`));
      void this.drain();
      return;
    }

    const now = Date.now();
    const waitMs = Math.max(0, now - next.enqueuedAt);
    this.startedCount += 1;
    this.totalWaitMs += waitMs;
    if (waitMs > this.maxWaitMs) this.maxWaitMs = waitMs;

    this.activeTask = next;
    this.activeStartedAt = now;
    if (this.isBackgroundEvalPriority(next.priority)) {
      this.lastBackgroundEvalStartedAt = now;
    }
    let result: unknown;
    let failure: unknown;
    let succeeded = false;
    try {
      if (this.prepareWorkload) {
        await this.prepareWorkload(next.workload, this.memoryBudgetMb, next.estimatedMemoryMb);
        next.signal?.throwIfAborted();
      }
      result = await this.activeContext.run(next.id, () => next.fn());
      succeeded = true;
    } catch (err) {
      failure = err;
    } finally {
      next.detachAbort?.();
      next.detachAbort = undefined;
      this.activeTask = null;
      this.activeStartedAt = null;
    }
    if (!next.settled) {
      next.settled = true;
      if (succeeded) {
        this.completedCount += 1;
        next.resolve(result);
      } else {
        next.reject(failure);
      }
    }
    void this.drain();
  }
}
