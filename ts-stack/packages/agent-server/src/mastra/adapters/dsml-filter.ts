/**
 * Compatibility for providers emitting DeepSeek tool calls as assistant text.
 * Remove when supported providers consistently send structured calls. Never
 * execute these fragments. Preserve quoted Markdown code examples.
 */
const OPEN = /^<[｜|]DSML[｜|]\s*((?:function_)?calls|invoke)(?=[\s/>])/i;
const CLOSE = {
  calls: /<\/[｜|]DSML[｜|]\s*(?:function_)?calls\s*>/i,
  invoke: /<\/[｜|]DSML[｜|]\s*invoke\s*>/i,
};
const prefixes = ["<|dsml|calls", "<|dsml|function_calls", "<|dsml|invoke"];

function partialOpen(tail: string): boolean {
  const normalized = tail
    .toLowerCase()
    .replaceAll("｜", "|")
    .replace(/^<\|dsml\|\s*/, "<|dsml|");
  return prefixes.some((prefix) => prefix.startsWith(normalized));
}

export class DsmlStreamFilter {
  private block: keyof typeof CLOSE | null = null;
  private pending = "";
  private skipLineBreak = false;
  private quote = "";

  push(chunk: string): string {
    let text = this.pending + chunk;
    this.pending = "";
    let out = "";
    while (text) {
      if (this.block) {
        const close = CLOSE[this.block].exec(text);
        if (!close) {
          // Retain only a possible split closing tag, never the tool payload.
          const last = text.lastIndexOf("<");
          if (last >= 0) this.pending = text.slice(last).replace(/\s+/g, " ").slice(-40);
          break;
        }
        text = text.slice(close.index + close[0].length);
        this.block = null;
        this.skipLineBreak = true;
        continue;
      }
      if (this.skipLineBreak) {
        if (text === "\r") {
          this.pending = text;
          break;
        }
        text = text.replace(/^\r?\n/, "");
        this.skipLineBreak = false;
      }
      const marker = text.search(/[<`]/);
      if (marker < 0) return out + text;
      out += text.slice(0, marker);
      text = text.slice(marker);
      const ticks = /^`+/.exec(text)?.[0];
      if (ticks) {
        if (ticks === text) {
          this.pending = ticks;
          break;
        }
        if (!this.quote) this.quote = ticks;
        else if (this.quote === ticks) this.quote = "";
        out += ticks;
        text = text.slice(ticks.length);
        continue;
      }
      const open = !this.quote && OPEN.exec(text);
      if (open) {
        this.block = open[1]?.toLowerCase() === "invoke" ? "invoke" : "calls";
        text = text.slice(open[0].length);
      } else if (!this.quote && !text.includes(">") && partialOpen(text)) {
        this.pending = text;
        break;
      } else {
        out += "<";
        text = text.slice(1);
      }
    }
    return out;
  }

  flush(): string {
    const remaining = this.block ? "" : this.pending;
    this.pending = "";
    this.block = null;
    this.skipLineBreak = false;
    this.quote = "";
    return remaining;
  }
}

export function stripLeakedDsml(text: string): string {
  const filter = new DsmlStreamFilter();
  return filter.push(text) + filter.flush();
}
