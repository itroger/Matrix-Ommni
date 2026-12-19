import type { Tool } from "@mastra/core/tools";
import type { InteractionMode } from "@matrix-agent/shared-types";
import { estimateToolSchemaTokens } from "../context/context-budget.ts";

/**
 * Dynamic tool loading.
 *
 * Mastra already resolves `tools` per step from `RequestContext`; Matrix uses
 * that native dynamic hook to avoid paying the prompt-token and local-model
 * reliability cost of exposing every tool on every turn. The catalog below only
 * supplies bilingual trigger aliases for Matrix/MCP tools — it is not a tool
 * runtime or registry, and execution/approval stays entirely with Mastra.
 */
interface ToolCatalogEntry {
  aliases: string[];
  group: string;
}

const TOOL_CATALOG: Record<string, ToolCatalogEntry> = {
  memory_save_fact: {
    group: "memory",
    aliases: ["remember", "save fact", "preference", "decision", "记住", "保存", "偏好", "决策"],
  },
  memory_recall: {
    group: "memory",
    aliases: ["recall", "memory", "remember", "之前", "记忆", "回忆", "历史"],
  },
  rag_ingest_path: {
    group: "rag",
    aliases: ["ingest", "index file", "knowledge base", "导入", "索引", "知识库", "文档入库"],
  },
  rag_list_documents: {
    group: "rag",
    aliases: ["list documents", "indexed documents", "文档列表", "已索引", "知识库列表"],
  },
  rag_vector_query: {
    group: "rag",
    aliases: [
      "knowledge base",
      "search docs",
      "rag",
      "retrieve",
      "知识库",
      "检索",
      "搜索文档",
      "资料",
    ],
  },
  rag_graph_query: {
    group: "rag",
    aliases: ["graph", "multi-hop", "relationship", "图谱", "关联", "多跳"],
  },
  workflow_run_daily_briefing: {
    group: "workflow",
    aliases: ["briefing", "daily briefing", "简报", "早报"],
  },
  workflow_resume_daily_briefing: {
    group: "workflow",
    aliases: ["resume workflow", "briefing", "approve", "恢复工作流", "确认简报"],
  },
  workflow_run_workspace_audit: {
    group: "workflow",
    aliases: ["audit", "repository review", "architecture", "审计", "架构检查", "项目检查"],
  },
  network_collaborate: {
    group: "network",
    aliases: [
      "collaborate",
      "multi-agent",
      "research report",
      "complex task",
      "协作",
      "多智能体",
      "综合调研",
      "复杂任务",
    ],
  },
  image_generate: {
    group: "image",
    aliases: ["image", "picture", "draw", "generate", "画图", "图片", "生成图", "海报"],
  },
  image_edit: {
    group: "image",
    aliases: ["edit image", "modify image", "修图", "编辑图片", "改图"],
  },
  apple_notes_list: {
    group: "macos",
    aliases: ["notes", "memo", "备忘录", "便签", "笔记"],
  },
  apple_notes_create: {
    group: "macos",
    aliases: ["create note", "save note", "write note", "新建备忘", "创建笔记", "记录到备忘录"],
  },
  apple_calendar_create: {
    group: "macos",
    aliases: [
      "create event",
      "add event",
      "schedule a meeting",
      "增加日程",
      "增加事件",
      "添加事件",
      "新建日程",
      "创建日程",
      "添加日程",
      "安排会议",
      "安排一个会议",
      "加入日历",
      "添加到日历",
      "写入日历",
      "记到日历",
      "创建日历事件",
    ],
  },
  apple_calendar_today: {
    group: "macos",
    aliases: ["calendar", "schedule", "meeting", "日历", "日程", "安排", "会议"],
  },
  apple_browser_search: {
    group: "macos",
    aliases: ["search web", "google", "browser", "网页搜索", "搜索网页", "谷歌"],
  },
  apple_browser_open_url: {
    group: "macos",
    aliases: ["open url", "website", "link", "打开网页", "网址", "打开链接"],
  },
  apple_app_open: {
    group: "macos",
    aliases: ["open app", "launch app", "打开应用", "启动应用", "打开软件", "打开 chrome"],
  },
  git_status: {
    group: "git",
    aliases: ["git", "status", "diff", "repo", "仓库状态", "工作区状态", "代码状态"],
  },
  ask_user: {
    group: "interaction",
    aliases: [
      "question",
      "ask",
      "clarify",
      "option",
      "choice",
      "confirm",
      "card",
      "提问",
      "问题",
      "选项",
      "卡片",
      "确认",
      "选择",
    ],
  },
};

const ALWAYS_LOADED_CHAT_TOOLS = new Set(["memory_save_fact", "memory_recall"]);
const CODE_ALWAYS_PREFIXES = ["project_", "mastra_workspace_"];

export interface ToolSelectionResult {
  tools: Record<string, Tool<any, any, any, any>>;
  selectedNames: string[];
  droppedNames: string[];
  estimatedToolSchemaTokens: number;
  maxTools: number;
  /** True when always-loaded core tools alone exceed the schema token budget. */
  schemaBudgetExceeded?: boolean;
}

function tokenizeQuery(query: string): string[] {
  const lower = query.toLowerCase();
  const words = lower.match(/[a-z0-9_.-]{2,}/g) ?? [];
  const tokens = new Set(words);
  // CJK queries usually have no spaces; add bigrams/trigrams so tool aliases
  // and descriptions still match without relying only on catalog aliases.
  for (const run of lower.match(/[\u4e00-\u9fff\u3400-\u4dbf]{2,}/g) ?? []) {
    for (let i = 0; i < run.length - 1; i++) {
      tokens.add(run.slice(i, i + 2));
    }
    if (run.length <= 4) tokens.add(run);
  }
  return Array.from(tokens);
}

function toolSchemaCost(name: string, tool: Tool<any, any, any, any>): number {
  return estimateToolSchemaTokens({
    [name]: { name, description: String(tool.description ?? "") },
  });
}

function scoreTool(
  name: string,
  tool: Tool<any, any, any, any>,
  queryLower: string,
  queryWords: string[],
): number {
  // "今天的日历增加日程" matches multiple generic read aliases. Prefer the
  // explicit write phrase without excluding reads from mixed requests.
  if (
    name === "apple_calendar_today" &&
    TOOL_CATALOG.apple_calendar_create?.aliases.some((alias) => queryLower.includes(alias))
  )
    return 0;
  const catalog = TOOL_CATALOG[name];
  let score = 0;
  if (catalog) {
    for (const alias of catalog.aliases) {
      if (alias.length < 2) continue;
      if (queryLower.includes(alias.toLowerCase())) score += 3;
    }
  }
  const nameWords = name
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 2);
  for (const word of nameWords) {
    if (queryWords.includes(word)) score += 2;
  }
  const description = String(tool.description ?? "").toLowerCase();
  for (const word of queryWords) {
    if (description.includes(word)) score += 1;
  }
  return score;
}

function isAlwaysLoaded(name: string, mode: InteractionMode, alwaysInclude?: ReadonlySet<string>) {
  if (alwaysInclude?.has(name)) return true;
  if (name === "ask_user") return true;
  if (mode === "chat" && ALWAYS_LOADED_CHAT_TOOLS.has(name)) return true;
  if (mode === "code" && CODE_ALWAYS_PREFIXES.some((prefix) => name.startsWith(prefix)))
    return true;
  if (mode === "code" && name === "delegate_opencode") return true;
  return false;
}

export function selectToolsForTurn(args: {
  tools: Record<string, Tool<any, any, any, any>>;
  query: string;
  mode: InteractionMode;
  maxTools: number;
  supportsTools?: boolean;
  alwaysInclude?: string[];
  /** Optional prompt-token ceiling for selected tool schemas. */
  maxToolSchemaTokens?: number;
}): ToolSelectionResult {
  const entries = Object.entries(args.tools);
  if (args.supportsTools === false || entries.length === 0) {
    return {
      tools: {},
      selectedNames: [],
      droppedNames: entries.map(([name]) => name),
      estimatedToolSchemaTokens: 0,
      maxTools: 0,
    };
  }

  const maxTools =
    Number.isFinite(args.maxTools) && args.maxTools > 0
      ? Math.trunc(args.maxTools)
      : entries.length;
  const queryLower = args.query.toLowerCase();
  const queryWords = tokenizeQuery(args.query);
  const alwaysSet = new Set(args.alwaysInclude ?? []);

  const ranked = entries
    .map(([name, tool], index) => ({
      name,
      tool,
      index,
      always: isAlwaysLoaded(name, args.mode, alwaysSet),
      score: scoreTool(name, tool, queryLower, queryWords),
    }))
    .sort((a, b) => {
      if (a.always !== b.always) return a.always ? -1 : 1;
      if (b.score !== a.score) return b.score - a.score;
      return a.index - b.index;
    });

  const maxSchemaTokens =
    typeof args.maxToolSchemaTokens === "number" &&
    Number.isFinite(args.maxToolSchemaTokens) &&
    args.maxToolSchemaTokens > 0
      ? Math.trunc(args.maxToolSchemaTokens)
      : Number.POSITIVE_INFINITY;
  const selected: typeof ranked = [];
  let schemaTokens = 0;
  for (const entry of ranked) {
    if (selected.length >= maxTools) break;
    const cost = toolSchemaCost(entry.name, entry.tool);
    if (
      !entry.always &&
      Number.isFinite(maxSchemaTokens) &&
      selected.length > 0 &&
      schemaTokens + cost > maxSchemaTokens
    ) {
      break;
    }
    selected.push(entry);
    schemaTokens += cost;
  }
  const selectedNames = selected.map((entry) => entry.name);
  const selectedSet = new Set(selectedNames);
  const droppedNames = entries.map(([name]) => name).filter((name) => !selectedSet.has(name));

  const tools = Object.fromEntries(
    selected.sort((a, b) => a.index - b.index).map((entry) => [entry.name, entry.tool]),
  ) as Record<string, Tool<any, any, any, any>>;

  return {
    tools,
    selectedNames: Object.keys(tools),
    droppedNames,
    estimatedToolSchemaTokens: estimateToolSchemaTokens(
      Object.fromEntries(
        Object.entries(tools).map(([name, tool]) => [
          name,
          { name, description: String(tool.description ?? "") },
        ]),
      ),
    ),
    maxTools,
    ...(Number.isFinite(maxSchemaTokens) && schemaTokens > maxSchemaTokens
      ? { schemaBudgetExceeded: true }
      : {}),
  };
}

/**
 * Applies one shared tool budget across all Mastra toolsets for a turn, so
 * multiple toolsets cannot each independently exceed the model's tool limit.
 */
export function selectToolsetsForTurn<
  T extends Record<string, Record<string, Tool<any, any, any, any>>>,
>(args: {
  toolsets: T;
  query: string;
  mode: InteractionMode;
  maxTools: number;
  supportsTools?: boolean;
  alwaysIncludeByToolset?: Record<string, string[]>;
  /** Optional prompt-token ceiling for selected tool schemas across all toolsets. */
  maxToolSchemaTokens?: number;
}): T {
  const entries: Array<{
    toolset: string;
    name: string;
    tool: Tool<any, any, any, any>;
    order: number;
    always: boolean;
    score: number;
  }> = [];
  let order = 0;
  const queryLower = args.query.toLowerCase();
  const queryWords = tokenizeQuery(args.query);
  for (const [toolset, tools] of Object.entries(args.toolsets)) {
    const alwaysSet = new Set(args.alwaysIncludeByToolset?.[toolset] ?? []);
    for (const [name, tool] of Object.entries(tools)) {
      entries.push({
        toolset,
        name,
        tool,
        order: order++,
        always: isAlwaysLoaded(name, args.mode, alwaysSet),
        score: scoreTool(name, tool, queryLower, queryWords),
      });
    }
  }
  if (args.supportsTools === false || entries.length === 0) {
    return Object.fromEntries(Object.keys(args.toolsets).map((name) => [name, {}])) as T;
  }
  const maxTools =
    Number.isFinite(args.maxTools) && args.maxTools > 0
      ? Math.trunc(args.maxTools)
      : entries.length;
  entries.sort((a, b) => {
    if (a.always !== b.always) return a.always ? -1 : 1;
    if (b.score !== a.score) return b.score - a.score;
    return a.order - b.order;
  });
  const maxSchemaTokens =
    typeof args.maxToolSchemaTokens === "number" &&
    Number.isFinite(args.maxToolSchemaTokens) &&
    args.maxToolSchemaTokens > 0
      ? Math.trunc(args.maxToolSchemaTokens)
      : Number.POSITIVE_INFINITY;
  const selectedEntries: typeof entries = [];
  let schemaTokens = 0;
  for (const entry of entries) {
    if (selectedEntries.length >= maxTools) break;
    const cost = toolSchemaCost(entry.name, entry.tool);
    if (
      !entry.always &&
      Number.isFinite(maxSchemaTokens) &&
      selectedEntries.length > 0 &&
      schemaTokens + cost > maxSchemaTokens
    ) {
      break;
    }
    selectedEntries.push(entry);
    schemaTokens += cost;
  }
  const selected = selectedEntries.sort((a, b) => a.order - b.order);
  const filtered: Record<string, Record<string, Tool<any, any, any, any>>> = {};
  for (const toolset of Object.keys(args.toolsets)) {
    filtered[toolset] = {};
  }
  for (const entry of selected) {
    filtered[entry.toolset]![entry.name] = entry.tool;
  }
  return filtered as T;
}

export function describeToolCatalog(): Array<{
  name: string;
  group: string;
  aliases: string[];
}> {
  return Object.entries(TOOL_CATALOG).map(([name, entry]) => ({
    name,
    group: entry.group,
    aliases: [...entry.aliases],
  }));
}
