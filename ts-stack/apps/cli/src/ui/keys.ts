import type { KeyEvent } from "@opentui/core";

const KITTY_ESC_RE = /^\x1b\[27(?:[:;][\d:;]*)?u$/;
const MODIFY_OTHER_KEYS_ESC_RE = /^\x1b\[27;\d+;27~$/;

export function isEscapeSequence(sequence: string): boolean {
  return (
    sequence === "\x1b" ||
    sequence === "\x1b\x1b" ||
    KITTY_ESC_RE.test(sequence) ||
    MODIFY_OTHER_KEYS_ESC_RE.test(sequence)
  );
}

export function isEscapeKey(key: KeyEvent): boolean {
  return (
    key.name === "escape" ||
    key.name === "esc" ||
    key.code === "Escape" ||
    key.code === "[27u" ||
    isEscapeSequence(key.raw) ||
    isEscapeSequence(key.sequence)
  );
}
