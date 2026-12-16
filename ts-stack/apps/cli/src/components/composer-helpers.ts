import os from "node:os";
import type { KeyBinding } from "@opentui/core";

export const PROMPT_KEY_BINDINGS: KeyBinding[] = [
  { name: "return", action: "submit" },
  { name: "kpenter", action: "submit" },
  { name: "return", shift: true, action: "newline" },
  { name: "return", meta: true, action: "newline" },
  { name: "j", ctrl: true, action: "newline" },
];

export function shortenHomePath(fullPath: string): string {
  const home = os.homedir();
  if (home && fullPath.startsWith(home)) {
    return `~${fullPath.slice(home.length) || "/"}`;
  }
  return fullPath;
}
