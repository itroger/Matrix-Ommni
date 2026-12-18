import { describe, expect, test } from "bun:test";
import type { Tool } from "@mastra/core/tools";
import {
  describeToolCatalog,
  selectToolsetsForTurn,
  selectToolsForTurn,
} from "../src/mastra/tools/tool-loader.ts";

function fakeTools(descriptions: Record<string, string>) {
  return Object.fromEntries(
    Object.entries(descriptions).map(([name, description]) => [
      name,
      { id: name, description } as unknown as Tool<any, any, any, any>,
    ]),
  );
}

describe("dynamic tool loading", () => {
  test("ranks Chinese/English query matches ahead of unrelated tools within maxTools", () => {
    const tools = fakeTools({
      memory_save_fact: "Persist an important fact into memory",
      apple_notes_create: "在 macOS 备忘录中创建一条新备忘",
      image_generate: "使用本地 FLUX 3 生成图片",
      git_status: "查看本地工作区 git 状态",
    });
    const selected = selectToolsForTurn({
      tools,
      query: "帮我新建一条备忘录，记录周五前的评测报告",
      mode: "chat",
      maxTools: 3,
    });
    expect(selected.selectedNames).toContain("apple_notes_create");
    expect(selected.selectedNames).toContain("memory_save_fact");
    expect(selected.selectedNames).toHaveLength(3);
    expect(selected.droppedNames).toHaveLength(1);
    expect(selected.estimatedToolSchemaTokens).toBeGreaterThan(0);
  });

  test("respects supportsTools=false and maxTools=0 profiles", () => {
    const tools = fakeTools({ memory_save_fact: "Save a fact" });
    const disabled = selectToolsForTurn({
      tools,
      query: "remember this",
      mode: "chat",
      maxTools: 8,
      supportsTools: false,
    });
    expect(disabled.tools).toEqual({});
    expect(disabled.selectedNames).toEqual([]);
    expect(disabled.droppedNames).toEqual(["memory_save_fact"]);
  });

  test("keeps memory tools always loaded for chat even without keyword overlap", () => {
    const tools = fakeTools({
      memory_save_fact: "Save fact",
      memory_recall: "Recall memory",
      image_generate: "Generate image",
    });
    const selected = selectToolsForTurn({
      tools,
      query: "hello",
      mode: "chat",
      maxTools: 2,
    });
    expect(selected.selectedNames).toEqual(["memory_save_fact", "memory_recall"]);
  });

  test("enforces one shared tool budget across multiple toolsets in code mode", () => {
    const toolsets = {
      mcp: fakeTools({
        apple_notes_create: "创建备忘录",
        git_status: "查看 git 状态",
      }),
      project: fakeTools({
        project_edit: "Edit a file",
        project_lsp: "Query definitions",
        project_structure: "Analyze structure",
      }),
      delegation: fakeTools({ delegate_opencode: "Delegate coding tasks" }),
    };
    const filtered = selectToolsetsForTurn({
      toolsets,
      query: "edit src/config.ts",
      mode: "code",
      maxTools: 4,
    });
    const names = Object.values(filtered).flatMap((toolset) => Object.keys(toolset));
    expect(names).toHaveLength(4);
    expect(names).toContain("project_edit");
    expect(names).toContain("delegate_opencode");
    expect(filtered.mcp).toBeDefined();
    expect(Object.keys(filtered.mcp ?? {})).toHaveLength(0);
  });

  test("catalog exposes bilingual aliases for built-in tools", () => {
    const catalog = describeToolCatalog();
    const rag = catalog.find((entry) => entry.name === "rag_vector_query");
    expect(rag?.aliases.some((alias) => alias.includes("知识库"))).toBe(true);
    expect(catalog.some((entry) => entry.name === "image_generate")).toBe(true);
  });
});
