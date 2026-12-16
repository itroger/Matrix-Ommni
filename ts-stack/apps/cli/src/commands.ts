import type { OpenCodeCommandInfo } from "@matrix-agent/shared-types";

export interface BuiltinSlashCommand {
  name: string;
  aliases: string[];
  usage: string;
  category: "Session" | "Mode & Model" | "View & Theme" | "System" | "Workspace";
  keybindHint?: string;
  description: string;
}

export const BUILTIN_SLASH_COMMANDS: BuiltinSlashCommand[] = [
  {
    name: "new",
    aliases: ["clear"],
    usage: "/new [title]",
    category: "Session",
    keybindHint: "ctrl+x n",
    description: "新建会话（可附带标题）",
  },
  {
    name: "sessions",
    aliases: ["s", "history", "resume"],
    usage: "/sessions",
    category: "Session",
    keybindHint: "ctrl+s",
    description: "搜索并切换历史会话",
  },
  {
    name: "chat",
    aliases: [],
    usage: "/chat <message>",
    category: "Session",
    description: "仅本轮使用对话 Agent",
  },
  {
    name: "code",
    aliases: [],
    usage: "/code <task>",
    category: "Session",
    description: "仅本轮使用编程 Agent",
  },
  {
    name: "tier",
    aliases: ["model", "m", "models"],
    usage: "/tier [local|cloud-fast]",
    category: "Mode & Model",
    keybindHint: "ctrl+k",
    description: "切换模型路由档位（本地 MLX / DeepSeek）",
  },
  {
    name: "sidebar",
    aliases: ["b"],
    usage: "/sidebar",
    category: "View & Theme",
    keybindHint: "ctrl+b",
    description: "显示或隐藏右侧上下文与变更侧边栏",
  },
  {
    name: "details",
    aliases: ["tools"],
    usage: "/details",
    category: "View & Theme",
    keybindHint: "ctrl+o",
    description: "展开或收起工具输出与 Diff 详情",
  },
  {
    name: "theme",
    aliases: ["t", "themes"],
    usage: "/theme [name]",
    category: "View & Theme",
    keybindHint: "ctrl+x t",
    description: "切换终端主题（Matrix / OpenCode / TokyoNight / Catppuccin）",
  },
  {
    name: "home",
    aliases: [],
    usage: "/home",
    category: "View & Theme",
    keybindHint: "ctrl+x h",
    description: "返回启动欢迎首页视图",
  },
  {
    name: "status",
    aliases: ["info", "mcp", "mcps"],
    usage: "/status",
    category: "System",
    keybindHint: "ctrl+x i",
    description: "查看 agent-server、PostgreSQL、MLX 队列与 MCP 工具状态",
  },
  {
    name: "help",
    aliases: ["h", "?"],
    usage: "/help",
    category: "System",
    keybindHint: "ctrl+p",
    description: "查看快捷键速查表与斜杠命令说明",
  },
  {
    name: "retry",
    aliases: [],
    usage: "/retry",
    category: "Session",
    description: "重试上一条发送失败的消息（复用原 clientRequestId）",
  },
  {
    name: "skill",
    aliases: ["skills"],
    usage: "/skill [id|name] [prompt]",
    category: "Workspace",
    description: "查看或使用聊天和项目技能",
  },
  {
    name: "refs",
    aliases: ["references"],
    usage: "/refs",
    category: "Workspace",
    description: "查看当前工作区引用（Code 模式）",
  },
  {
    name: "quit",
    aliases: ["exit", "q"],
    usage: "/quit",
    category: "System",
    keybindHint: "ctrl+c",
    description: "安全退出 Matrix Agent CLI",
  },
];

export interface SlashSuggestionItem {
  command: string;
  description: string;
  keybindHint?: string;
}

export function matchSlashSuggestions(
  input: string,
  projectCommands: OpenCodeCommandInfo[] = [],
): SlashSuggestionItem[] {
  const trimmed = input.trimStart();
  if (!trimmed.startsWith("/")) return [];
  const afterSlash = trimmed.slice(1);
  if (afterSlash.includes(" ") || afterSlash.includes("\n")) return [];
  const token = afterSlash.toLowerCase();

  const builtinNames = new Set(BUILTIN_SLASH_COMMANDS.map((c) => c.name));
  const all = [
    ...BUILTIN_SLASH_COMMANDS.map((cmd) => ({
      command: `/${cmd.name}`,
      aliases: cmd.aliases,
      keybindHint: cmd.keybindHint,
      description: cmd.description,
    })),
    ...projectCommands
      .filter((cmd) => !builtinNames.has(cmd.name))
      .map((cmd) => ({
        command: `/${cmd.name}`,
        aliases: [] as string[],
        keybindHint: "project",
        description: cmd.description || "项目命令",
      })),
  ];

  if (!token) return all.slice(0, 8);

  return all
    .filter(
      (item) =>
        item.command.slice(1).toLowerCase().startsWith(token) ||
        item.aliases.some((alias) => alias.toLowerCase().startsWith(token)),
    )
    .slice(0, 8);
}
