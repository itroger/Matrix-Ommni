import { createCodePlugin } from "@streamdown/code";
import { Component, type ComponentProps, type ReactNode } from "react";
import { Streamdown } from "streamdown";

// ---------------------------------------------------------------------------
// Shared Streamdown configuration (Shiki dual theme, img override, mermaid)
// ---------------------------------------------------------------------------

export const STREAMDOWN_SHIKI_THEME: ["github-light", "github-dark"] = [
  "github-light",
  "github-dark",
];

export const STREAMDOWN_PLUGINS: NonNullable<ComponentProps<typeof Streamdown>["plugins"]> = {
  code: createCodePlugin({
    themes: STREAMDOWN_SHIKI_THEME,
  }),
};

export const STREAMDOWN_CONTROLS: NonNullable<ComponentProps<typeof Streamdown>["controls"]> = {
  mermaid: false,
};

export const STREAMDOWN_COMPONENTS: NonNullable<ComponentProps<typeof Streamdown>["components"]> = {
  // Override default Streamdown image wrapper (which puts <div> inside <p> and triggers React 19 DOM nesting errors)
  img: ({ src, alt }) => {
    if (!src || typeof src !== "string") return null;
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
  const lines = text.trim().split("\n").map((l) => l.trim()).filter(Boolean);
  return (lines[lines.length - 1] ?? "").replace(/^[#>*\-\s]+/, "").slice(0, 160);
}

/** Compact, non-animated markdown renderer for reasoning text. */
export function ReasoningMarkdown({ text }: { text: string }) {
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
}

/**
 * Full-fidelity assistant markdown block with streaming caret. This is the
 * canonical answer renderer: Web's TranscriptView and the WKWebView render
 * bundle both consume it, so typography stays identical across surfaces.
 */
export function MarkdownBlock({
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
}
