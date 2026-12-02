import { SyntaxStyle, type CliRenderer } from "@opentui/core";
import type { InteractionMode } from "@matrix-agent/shared-types";

export interface ThemePalette {
  id: string;
  name: string;
  description: string;

  bg: string;
  bgPanel: string;
  bgElement: string;
  bgElevated: string;
  bgHighlight: string;
  bgScrim: string;

  border: string;
  borderSubtle: string;
  borderActive: string;
  borderWarning: string;
  borderDanger: string;

  primary: string;
  secondary: string;
  accent: string;
  success: string;
  warning: string;
  error: string;
  info: string;

  text: string;
  textMuted: string;
  textDim: string;
  textBright: string;

  diffAddedBg: string;
  diffRemovedBg: string;
  diffAddedSign: string;
  diffRemovedSign: string;

  modeColors: {
    chat: string;
    code: string;
  };
}

export const THEMES: Record<string, ThemePalette> = {
  matrix: {
    id: "matrix",
    name: "Matrix Emerald",
    description: "Matrix Agent 默认黑曜石翠绿终端配色",
    bg: "#0a0e14",
    bgPanel: "#0e141d",
    bgElement: "#131b26",
    bgElevated: "#172130",
    bgHighlight: "#1e2c40",
    bgScrim: "#05070a",
    border: "#223046",
    borderSubtle: "#182232",
    borderActive: "#00ff87",
    borderWarning: "#f59e0b",
    borderDanger: "#ef4444",
    primary: "#00ff87",
    secondary: "#22d3ee",
    accent: "#a78bfa",
    success: "#10b981",
    warning: "#f59e0b",
    error: "#f87171",
    info: "#38bdf8",
    text: "#e2e8f0",
    textMuted: "#94a3b8",
    textDim: "#64748b",
    textBright: "#f8fafc",
    diffAddedBg: "#0d2818",
    diffRemovedBg: "#2d1215",
    diffAddedSign: "#34d399",
    diffRemovedSign: "#f87171",
    modeColors: {
      chat: "#22d3ee",
      code: "#00ff87",
    },
  },
  opencode: {
    id: "opencode",
    name: "OpenCode Dark",
    description: "OpenCode V2 极简深灰琥珀配色",
    bg: "#0a0a0a",
    bgPanel: "#141414",
    bgElement: "#1e1e1e",
    bgElevated: "#242424",
    bgHighlight: "#2e2e2e",
    bgScrim: "#050505",
    border: "#303030",
    borderSubtle: "#222222",
    borderActive: "#fab283",
    borderWarning: "#f5a742",
    borderDanger: "#e06c75",
    primary: "#fab283",
    secondary: "#5c9cf5",
    accent: "#9d7cd8",
    success: "#7fd88f",
    warning: "#f5a742",
    error: "#e06c75",
    info: "#56b6c2",
    text: "#eeeeee",
    textMuted: "#9a9a9a",
    textDim: "#666666",
    textBright: "#ffffff",
    diffAddedBg: "#14291a",
    diffRemovedBg: "#2e1518",
    diffAddedSign: "#7fd88f",
    diffRemovedSign: "#e06c75",
    modeColors: {
      chat: "#5c9cf5",
      code: "#fab283",
    },
  },
  tokyonight: {
    id: "tokyonight",
    name: "Tokyo Night",
    description: "经典柔和蓝紫夜色终端主题",
    bg: "#1a1b26",
    bgPanel: "#16161e",
    bgElement: "#1f2335",
    bgElevated: "#24283b",
    bgHighlight: "#292e42",
    bgScrim: "#0f0f14",
    border: "#3b4261",
    borderSubtle: "#292e42",
    borderActive: "#7aa2f7",
    borderWarning: "#e0af68",
    borderDanger: "#f7768e",
    primary: "#7aa2f7",
    secondary: "#7dcfff",
    accent: "#bb9af7",
    success: "#9ece6a",
    warning: "#e0af68",
    error: "#f7768e",
    info: "#2ac3de",
    text: "#c0caf5",
    textMuted: "#9aa5ce",
    textDim: "#565f89",
    textBright: "#e0e6ff",
    diffAddedBg: "#1b2b24",
    diffRemovedBg: "#311b24",
    diffAddedSign: "#9ece6a",
    diffRemovedSign: "#f7768e",
    modeColors: {
      chat: "#7dcfff",
      code: "#bb9af7",
    },
  },
  catppuccin: {
    id: "catppuccin",
    name: "Catppuccin Mocha",
    description: "温暖舒适的高对比度丝绒暗色主题",
    bg: "#1e1e2e",
    bgPanel: "#181825",
    bgElement: "#24273a",
    bgElevated: "#313244",
    bgHighlight: "#45475a",
    bgScrim: "#11111b",
    border: "#45475a",
    borderSubtle: "#313244",
    borderActive: "#cba6f7",
    borderWarning: "#f9e2af",
    borderDanger: "#f38ba8",
    primary: "#cba6f7",
    secondary: "#89dceb",
    accent: "#f5c2e7",
    success: "#a6e3a1",
    warning: "#f9e2af",
    error: "#f38ba8",
    info: "#89b4fa",
    text: "#cdd6f4",
    textMuted: "#a6adc8",
    textDim: "#6c7086",
    textBright: "#ffffff",
    diffAddedBg: "#1e3328",
    diffRemovedBg: "#361f29",
    diffAddedSign: "#a6e3a1",
    diffRemovedSign: "#f38ba8",
    modeColors: {
      chat: "#89dceb",
      code: "#cba6f7",
    },
  },
};

export const DEFAULT_THEME_ID = "matrix";

export function resolveModeColor(theme: ThemePalette, mode: InteractionMode): string {
  return mode === "code" ? theme.modeColors.code : theme.modeColors.chat;
}

export function createThemeSyntaxStyle(renderer: CliRenderer, theme: ThemePalette): SyntaxStyle {
  return SyntaxStyle.fromStyles(
    {
      default: { fg: theme.text },
      conceal: { fg: theme.textDim, dim: true },
      "markup.heading": { fg: theme.primary, bold: true },
      "markup.heading.1": { fg: theme.primary, bold: true },
      "markup.heading.2": { fg: theme.secondary, bold: true },
      "markup.heading.3": { fg: theme.info, bold: true },
      "markup.list": { fg: theme.primary, bold: true },
      "markup.quote": { fg: theme.textMuted, italic: true },
      "markup.bold": { fg: theme.textBright, bold: true },
      "markup.strong": { fg: theme.textBright, bold: true },
      "markup.italic": { fg: theme.text, italic: true },
      "markup.strikethrough": { fg: theme.textDim, strikethrough: true },
      "markup.raw": { fg: theme.secondary, bg: theme.bgElement },
      "markup.raw.inline": { fg: theme.secondary, bg: theme.bgElement },
      "markup.raw.block": { fg: theme.text, bg: theme.bgPanel },
      "markup.link": { fg: theme.info, underline: true },
      "markup.link.url": { fg: theme.textDim, underline: true },
      keyword: { fg: theme.accent, bold: true },
      "keyword.control": { fg: theme.accent, bold: true },
      "keyword.function": { fg: theme.accent, bold: true },
      string: { fg: theme.success },
      comment: { fg: theme.textDim, italic: true },
      function: { fg: theme.secondary },
      "function.call": { fg: theme.secondary },
      method: { fg: theme.secondary },
      number: { fg: theme.warning },
      boolean: { fg: theme.warning, bold: true },
      constant: { fg: theme.warning },
      type: { fg: theme.info },
      "type.builtin": { fg: theme.info },
      variable: { fg: theme.text },
      "variable.parameter": { fg: theme.textMuted },
      property: { fg: theme.info },
      operator: { fg: theme.primary },
      punctuation: { fg: theme.textMuted },
    },
    renderer.nativeScene,
  );
}
