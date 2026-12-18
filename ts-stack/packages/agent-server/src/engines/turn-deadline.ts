/**
 * Idle deadline for a model turn, not a wall-clock cap on the whole turn.
 * Stream activity re-arms it, while tools and approval waits can suspend it
 * when they have their own lifecycle and timeout handling.
 */
export class TurnDeadline {
  private readonly controller = new AbortController();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private suspendedCount = 0;

  constructor(
    private readonly idleTimeoutMs: number,
    external?: AbortSignal,
  ) {
    if (external?.aborted) {
      this.controller.abort(external.reason);
    } else if (external) {
      external.addEventListener("abort", () => this.controller.abort(external.reason), {
        once: true,
      });
    }
    this.arm();
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  get aborted(): boolean {
    return this.controller.signal.aborted;
  }

  /** Pushes the idle deadline out; call on every stream event. */
  touch(minimumMs = 0): void {
    if (this.suspendedCount === 0 && !this.controller.signal.aborted) {
      this.arm(Math.max(this.idleTimeoutMs, minimumMs));
    }
  }

  /** Freezes the deadline while a tool / approval wait runs under its own budget. */
  suspend(): void {
    this.suspendedCount += 1;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  /** Re-arms the deadline after the last suspended section completes. */
  resume(): void {
    this.suspendedCount = Math.max(0, this.suspendedCount - 1);
    if (this.suspendedCount === 0 && !this.controller.signal.aborted) {
      this.arm();
    }
  }

  /** Clears the pending timer once the turn settles (completed or failed). */
  dispose(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  private arm(timeoutMs = this.idleTimeoutMs): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.controller.abort(new DOMException("The operation timed out.", "TimeoutError"));
    }, timeoutMs);
  }
}
