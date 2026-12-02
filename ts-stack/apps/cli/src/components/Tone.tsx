import type { JSX } from "@opentui/solid";

export interface ToneProps {
  fg?: string;
  bg?: string;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  dim?: boolean;
  children?: JSX.Element;
}

/**
 * Inline styled span inside an OpenTUI <text> node.
 */
export function Tone(props: ToneProps) {
  const spanStyleProps = () => ({
    style: {
      fg: props.fg,
      bg: props.bg,
      bold: props.bold,
      italic: props.italic,
      underline: props.underline,
      dim: props.dim,
    },
  });

  return <span {...(spanStyleProps() as Record<string, unknown>)}>{props.children}</span>;
}
