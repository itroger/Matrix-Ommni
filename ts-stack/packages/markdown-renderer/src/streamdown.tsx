import { parseInlineMarkdown } from "./inline.ts";
import { createCjkPlugin } from "@streamdown/cjk";
import { createCodePlugin } from "@streamdown/code";
import { createMathPlugin } from "@streamdown/math";
import type { MermaidConfig, MermaidInstance } from "@streamdown/mermaid";
import { Component, type ComponentProps, memo, type ReactNode } from "react";
import { Streamdown } from "streamdown";

// ---------------------------------------------------------------------------
// Lazy Mermaid plugin
// ---------------------------------------------------------------------------
//
// Streamdown calls plugin.getMermaid(config) synchronously and then awaits
// instance.render(id, source). We therefore return a shell instance whose
// render() awaits the dynamic import before delegating to the real mermaid
// instance. The module-level promise memoizes the runtime across every
// Streamdown surface (Web transcript + WKWebView bundle).

const MERMAID_DEFAULT_CONFIG: MermaidConfig = {
  securityLevel: "strict",
  theme: "neutral",
};

let mermaidInstance: Promise<MermaidInstance> | null = null;
let mermaidAppliedConfig: MermaidConfig | null = null;

export const STREAMDOWN_MERMAID_PLUGIN: NonNullable<
  ComponentProps<typeof Streamdown>["plugins"]
>["mermaid"] = {
  language: "mermaid",
  name: "mermaid",
  type: "diagram",
  getMermaid: (config?: MermaidConfig) => {
    if (!mermaidInstance) {
      mermaidInstance = import("@streamdown/mermaid").then((mod) =>
        mod
          .createMermaidPlugin({ config: { ...MERMAID_DEFAULT_CONFIG, ...(config ?? {}) } })
          .getMermaid(),
      );
      mermaidAppliedConfig = { ...MERMAID_DEFAULT_CONFIG, ...(config ?? {}) };
    }
    return {
      // Config changes after load are applied on the next render().
      initialize: () => {},
      render: (id: string, source: string) => {
        const merged: MermaidConfig = { ...MERMAID_DEFAULT_CONFIG, ...(config ?? {}) };
        const instancePromise = mermaidInstance;
        if (!instancePromise) throw new Error("mermaid instance missing");
        return instancePromise.then((instance) => {
          const applied = mermaidAppliedConfig ?? MERMAID_DEFAULT_CONFIG;
          if (JSON.stringify(applied) !== JSON.stringify(merged)) {
            instance.initialize(merged);
            mermaidAppliedConfig = merged;
          }
          return instance.render(id, source);
        });
      },
    };
  },
};

// ---------------------------------------------------------------------------
// Shared Streamdown configuration
// ---------------------------------------------------------------------------

export const STREAMDOWN_SHIKI_THEME: ["github-light", "github-dark"] = [
  "github-light",
  "github-dark",
];

export const STREAMDOWN_PLUGINS: NonNullable<ComponentProps<typeof Streamdown>["plugins"]> = {
  // CJK emphasis handling: CommonMark treats `倾向于**“户外”**，` as literal
  // asterisks because `**` is adjacent to CJK punctuation on both sides.
  // remark-cjk-friendly restores the expected bold/italic parsing.
  cjk: createCjkPlugin(),
  code: createCodePlugin({
    themes: STREAMDOWN_SHIKI_THEME,
  }),
  // KaTeX math rendering. Single-dollar inline math is ON because model
  // output routinely uses $x$ delimiters; currency amounts like "$20" stay
  // literal as long as they are not wrapped in a matching pair of dollars.
  math: createMathPlugin({ singleDollarTextMath: true }),
  // Mermaid diagram rendering (```mermaid code fences). Lazy: the mermaid
  // runtime (~2MB minified) is only fetched when a diagram is actually
  // rendered, keeping it out of the main JS bundle.
  mermaid: STREAMDOWN_MERMAID_PLUGIN,
};

export const STREAMDOWN_CONTROLS: NonNullable<ComponentProps<typeof Streamdown>["controls"]> = {
  mermaid: true,
};

// ---------------------------------------------------------------------------
// Markdown image policy — external images must never auto-load
// ---------------------------------------------------------------------------
//
// Markdown from model output / RAG documents can embed arbitrary remote
// image URLs. Auto-fetching them would leak the reader's IP to third
// parties and enables tracking pixels, so only local sources render as
// <img>: data: URIs, blob: URIs, the WKWebView's app://local asset scheme
// and same-origin relative/absolute paths. Everything else (http/https and
// unknown schemes) degrades to a plain link the user must click on
// deliberately. The Web app additionally enforces this via a CSP
// img-src header/meta (apps/web/vite.config.ts, apps/web/index.html) and the WKWebView bundle via a
// CSP meta tag (apps/webview/index.html).

const IMAGE_SCHEME_ALLOWLIST =
  /^(data:image\/(png|jpe?g|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon|ico)[;,]|blob:|app:\/\/local\/)/i;

/** True when a URL parses with an explicit http: or https: scheme. */
export function isHttpUrl(url: string): boolean {
  try {
    const parsed = new URL(url.trim());
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

/** True when a markdown image src may be fetched and rendered inline. */
export function isSafeImageSrc(src: string): boolean {
  const trimmed = src.trim();
  if (!trimmed) return false;
  if (IMAGE_SCHEME_ALLOWLIST.test(trimmed)) return true;
  // Relative (./img.png, ../img.png) and site-absolute (/img.png) URLs are
  // same-origin. Anything with a scheme (https:, http:, javascript:, …) or a
  // protocol-relative URL (//host/img.png) is NOT.
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) || trimmed.startsWith("//")) return false;
  return !trimmed.startsWith("#");
}

export const STREAMDOWN_COMPONENTS: NonNullable<ComponentProps<typeof Streamdown>["components"]> = {
  // Override default Streamdown image wrapper (which puts <div> inside <p> and triggers React 19 DOM nesting errors)
  img: ({ src, alt }) => {
    if (!src || typeof src !== "string") return null;
    if (!isSafeImageSrc(src)) {
      // External image: never fetch. Offer http(s) URLs as an explicit link so
      // the reference stays visible without a network request; render any other
      // scheme (javascript:, data:, file:, custom) as non-clickable text.
      const label =
        typeof alt === "string" && alt.trim()
          ? alt.trim()
          : "External image (not loaded automatically)";
      if (isHttpUrl(src)) {
        return (
          <a
            href={src}
            target="_blank"
            rel="noopener noreferrer nofollow"
            className="my-1 inline-flex max-w-full items-center gap-1 truncate rounded-lg border border-border px-2 py-0.5 text-xs text-ink-muted underline decoration-dotted"
            title={src}
          >
            <span aria-hidden>🖼</span>
            <span className="truncate">{label}</span>
          </a>
        );
      }
      return (
        <span
          className="my-1 inline-flex max-w-full items-center gap-1 truncate rounded-lg border border-border px-2 py-0.5 text-xs text-ink-muted"
          title={label}
        >
          <span aria-hidden>🖼</span>
          <span className="truncate">{label}</span>
        </span>
      );
    }
    return (
      <img
        src={src}
        alt={typeof alt === "string" ? alt : ""}
        loading="lazy"
        className="my-2 inline-block max-h-96 max-w-full rounded-xl border border-border object-contain"
      />
    );
  },
};

export const STREAMDOWN_MERMAID: NonNullable<ComponentProps<typeof Streamdown>["mermaid"]> = {
  errorComponent: ({ chart }) => (
    <pre className="my-3 overflow-x-auto rounded-xl border border-border bg-pre-bg p-3 font-mono text-xs text-ink">
      <code>{chart}</code>
    </pre>
  ),
};

// ---------------------------------------------------------------------------
// Error boundary — a malformed chunk must never blank the whole transcript
// ---------------------------------------------------------------------------

export class StreamdownErrorBoundary extends Component<
  { content: string; children: ReactNode },
  { hasError: boolean }
> {
  constructor(props: { content: string; children: ReactNode }) {
    super(props);
    this.state = { hasError: false };
  }

  static getDerivedStateFromError(): { hasError: boolean } {
    return { hasError: true };
  }

  componentDidCatch(error: Error) {
    console.warn("[StreamdownErrorBoundary]", error);
  }

  componentDidUpdate(prevProps: { content: string }) {
    if (this.state.hasError && prevProps.content !== this.props.content) {
      this.setState({ hasError: false });
    }
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="whitespace-pre-wrap font-sans text-sm leading-relaxed text-ink">
          {this.props.content}
        </div>
      );
    }
    return this.props.children;
  }
}

// ---------------------------------------------------------------------------
// Markdown blocks — the single rendering primitive reused by Web & WebView
// ---------------------------------------------------------------------------

/** Last non-empty line of streaming reasoning, used as a live one-line preview. */
export function reasoningTail(text: string): string {
  const lines = text
    .trim()
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  return (lines[lines.length - 1] ?? "").replace(/^[#>*\-\s]+/, "").slice(0, 160);
}

export const InlineMarkdown = memo(function InlineMarkdown({
  text,
  className,
  block = false,
}: {
  text: string;
  className?: string;
  /** Render as a block so sibling labels/descriptions stack vertically. */
  block?: boolean;
}) {
  return (
    <span className={["inline-markdown", block && "inline-markdown-block", className].filter(Boolean).join(" ")}>
      {parseInlineMarkdown(text).map((segment, index) => {
        const content = segment.code ? <code>{segment.text}</code> : segment.text;
        const styled = segment.italic ? <em>{content}</em> : content;
        return segment.bold ? (
          <strong key={index} data-streamdown="strong">{styled}</strong>
        ) : (
          <span key={index}>{styled}</span>
        );
      })}
    </span>
  );
});

/** Compact, non-animated markdown renderer for reasoning text (memoized to skip re-parse on sibling deltas). */
export const ReasoningMarkdown = memo(function ReasoningMarkdown({ text }: { text: string }) {
  return (
    <div className="claude-streamdown reasoning-md">
      <StreamdownErrorBoundary content={text}>
        <Streamdown
          mode="static"
          plugins={STREAMDOWN_PLUGINS}
          shikiTheme={STREAMDOWN_SHIKI_THEME}
          controls={STREAMDOWN_CONTROLS}
          components={STREAMDOWN_COMPONENTS}
          mermaid={STREAMDOWN_MERMAID}
        >
          {text}
        </Streamdown>
      </StreamdownErrorBoundary>
    </div>
  );
});

/**
 * Full-fidelity assistant markdown block with streaming caret. This is the
 * canonical answer renderer: Web's TranscriptView and the WKWebView render
 * bundle both consume it, so typography stays identical across surfaces.
 * Memoized so completed parts inside an actively streaming multi-part turn
 * never re-parse Markdown / Shiki / KaTeX / Mermaid on subsequent deltas.
 */
export const MarkdownBlock = memo(function MarkdownBlock({
  text,
  streaming = false,
  className,
}: {
  text: string;
  streaming?: boolean;
  className?: string;
}) {
  return (
    <div className={className ? `claude-streamdown ${className}` : "claude-streamdown"}>
      <StreamdownErrorBoundary content={text}>
        <Streamdown
          mode={streaming ? "streaming" : "static"}
          isAnimating={streaming}
          caret="block"
          plugins={STREAMDOWN_PLUGINS}
          shikiTheme={STREAMDOWN_SHIKI_THEME}
          controls={STREAMDOWN_CONTROLS}
          components={STREAMDOWN_COMPONENTS}
          mermaid={STREAMDOWN_MERMAID}
        >
          {text}
        </Streamdown>
      </StreamdownErrorBoundary>
    </div>
  );
});
