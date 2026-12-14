/**
 * Model-output degeneration guard.
 *
 * Local models (MLX gemma, etc.) occasionally degenerate mid-generation into a
 * repetition loop (`ownces ownces ownces …`) or hallucinated role markers.
 * Historically those tokens streamed straight into the transcript as garbage.
 * This guard detects the loop while it is forming, aborts the stream, and
 * surfaces an explicit error instead — no silent garbage, no timeout wait.
 *
 * Detection is string-level and streaming-friendly: on every delta it checks
 * whether the tail ends with a short period (1–64 chars) repeated at least
 * `MIN_REPEATS` times. Periods without letters/numbers (indentation, `---`
 * markdown rules, `====` separators) are ignored so normal code/markdown
 * output never trips the guard.
 */

const MAX_PERIOD_CHARS = 64;
const MIN_REPEATS = 8;
const MIN_REPEATED_CHARS = 24;
/** Cap on repeats counted per period, bounding per-delta work. */
const MAX_COUNTED_REPEATS = 128;
/** Rolling window; loops longer than this are caught on a later delta. */
const MAX_TAIL_CHARS = 4096;
/** A period must contain at least one letter or number to be meaningful. */
const PERIOD_MEANINGFUL_RE = /\p{L}|\p{N}/u;

export class ModelDegenerationError extends Error {
  constructor(loopPreview: string) {
    super(
      `模型输出退化：生成陷入重复循环，已中止。重复片段：「${loopPreview}」。请重试或切换模型。`,
    );
    this.name = "ModelDegenerationError";
  }
}

export interface DegenerationVerdict {
  tripped: boolean;
  /**
   * Absolute character count of the clean prefix (measured across all deltas
   * observed so far). Everything after this point in the accumulated text is
   * loop garbage and should be trimmed before the final snapshot is emitted.
   */
  cleanLength: number;
  /** Short human-readable preview of the repeated fragment. */
  preview: string;
}

interface DetectedLoop {
  period: string;
  repeats: number;
}

export class RepetitionGuard {
  private tail = "";
  private total = 0;
  private tripped = false;

  /**
   * Feed one text delta. Returns a verdict; when `tripped` is true the guard
   * latches and subsequent `observe` calls are no-ops.
   */
  observe(delta: string): DegenerationVerdict {
    if (this.tripped || !delta) {
      return { tripped: false, cleanLength: this.total, preview: "" };
    }
    this.total += delta.length;
    this.tail = (this.tail + delta).slice(-MAX_TAIL_CHARS);

    const loop = this.detectLoop(this.tail);
    if (!loop) {
      return { tripped: false, cleanLength: this.total, preview: "" };
    }
    this.tripped = true;
    const cleanLength = Math.max(0, this.total - loop.repeats * loop.period.length);
    const preview = loop.period.trim().slice(0, 40);
    return { tripped: true, cleanLength, preview };
  }

  reset(): void {
    this.tail = "";
    this.total = 0;
    this.tripped = false;
  }

  private detectLoop(tail: string): DetectedLoop | null {
    const n = tail.length;
    const maxPeriod = Math.min(MAX_PERIOD_CHARS, Math.floor(n / MIN_REPEATS));
    for (let p = 1; p <= maxPeriod; p++) {
      const period = tail.slice(n - p);
      if (!PERIOD_MEANINGFUL_RE.test(period)) continue;

      let repeats = 1;
      const maxRepeats = Math.min(MAX_COUNTED_REPEATS, Math.floor(n / p));
      while (repeats < maxRepeats) {
        const segment = tail.slice(n - (repeats + 1) * p, n - repeats * p);
        if (segment !== period) break;
        repeats += 1;
      }
      if (repeats >= MIN_REPEATS && repeats * p >= MIN_REPEATED_CHARS) {
        return { period, repeats };
      }
    }
    return null;
  }
}
