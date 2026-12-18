/**
 * Accumulates OpenCode text/reasoning parts.
 *
 * OpenCode emits `session.*.started` / `.delta` / `.ended` events. Deltas are
 * ephemeral and can be missed (reconnect, retry, late subscription), while the
 * matching `.ended` event carries the authoritative full text. This helper
 * emits the minimum missing suffix and keeps a final, authoritative assembly
 * for persistence and `message.completed`.
 */
export class StreamPartAccumulator {
  private readonly parts = new Map<string, { emitted: string; final?: string }>();
  private readonly order: string[] = [];
  private emittedText = "";

  constructor(private readonly separator = "\n\n") {}

  private ensure(key: string): { emitted: string; final?: string } {
    let part = this.parts.get(key);
    if (!part) {
      part = { emitted: "" };
      this.parts.set(key, part);
      this.order.push(key);
    }
    return part;
  }

  private get needsSeparator(): boolean {
    return this.emittedText.length > 0 && !this.emittedText.endsWith("\n");
  }

  start(key: string): void {
    this.ensure(key);
  }

  /** Current known text for a part (authoritative `.ended` value if present). */
  partText(key: string): string {
    const part = this.parts.get(key);
    return part?.final ?? part?.emitted ?? "";
  }

  /** Returns the text to stream to clients for this delta (may include a separator). */
  delta(key: string, delta: string): string {
    if (!delta) return "";

    const part = this.ensure(key);
    if (part.final !== undefined) return "";

    const firstChunk = part.emitted.length === 0;
    const prefix = firstChunk && this.needsSeparator ? this.separator : "";
    part.emitted += delta;
    this.emittedText += prefix + delta;
    return prefix + delta;
  }

  /**
   * Reconciles a durable `.ended` full text with already-streamed deltas.
   * Returns only the missing suffix (or the full text when no delta arrived).
   * If the authoritative text disagrees with the deltas (e.g. provider retry),
   * nothing is appended to avoid duplication; `finalText()` still uses the
   * authoritative value.
   */
  end(key: string, finalText: string): string {
    const part = this.ensure(key);
    if (part.final !== undefined) return "";

    part.final = finalText;

    // Some providers emit an empty `.ended` payload after streaming deltas;
    // never let that wipe the text already streamed to clients.
    if (!finalText && part.emitted) {
      part.final = part.emitted;
      return "";
    }

    // If a later part already started streaming, appending this part's suffix
    // now would put it out of order. The final assembly still includes it.
    const isLastPart = this.order[this.order.length - 1] === key;
    if (!isLastPart) return "";

    if (!finalText.startsWith(part.emitted)) {
      part.emitted = finalText;
      return "";
    }

    const missing = finalText.slice(part.emitted.length);
    if (!missing) return "";

    const firstChunk = part.emitted.length === 0;
    const prefix = firstChunk && this.needsSeparator ? this.separator : "";
    part.emitted = finalText;
    this.emittedText += prefix + missing;
    return prefix + missing;
  }

  finalText(): string {
    let out = "";
    for (const key of this.order) {
      const part = this.parts.get(key);
      const value = part?.final ?? part?.emitted ?? "";
      if (!value) continue;
      if (out.length > 0 && !out.endsWith("\n")) out += this.separator;
      out += value;
    }
    return out;
  }
}
