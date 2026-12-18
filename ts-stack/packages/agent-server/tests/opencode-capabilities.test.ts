import { describe, expect, test } from "bun:test";
import { encodeBytesForJson } from "../src/mastra/workspace/file-encoding.ts";
import {
  decodeFileWritePayload,
  findOpencodeFiles,
  listOpencodeCommands,
  listOpencodeFiles,
  listOpencodeReferences,
  listOpencodeSkills,
  readOpencodeFile,
  readOpencodeSkillFile,
  writeOpencodeFile,
} from "../src/opencode/client/capabilities.ts";
import type { OpenCodeClient } from "../src/opencode/client/sdk.ts";

describe("opencode-capabilities", () => {
  test("rechecks an empty project skill list during cold discovery", async () => {
    let calls = 0;
    const client = {
      skill: {
        list: async () => ({
          data: ++calls === 1 ? [] : [{ id: "s", name: "review" }],
        }),
      },
    } as unknown as OpenCodeClient;
    expect((await listOpencodeSkills(client, "/project"))[0]?.id).toBe("s");
    expect(calls).toBe(2);
  });

  test("encodeBytesForJson returns utf8 for valid text and base64 for binary payloads", () => {
    const textBytes = new TextEncoder().encode("hello 世界\n");
    expect(encodeBytesForJson(textBytes)).toEqual({
      content: "hello 世界\n",
      encoding: "utf8",
      sizeBytes: textBytes.byteLength,
    });

    const nulBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]);
    expect(encodeBytesForJson(nulBytes)).toEqual({
      content: Buffer.from(nulBytes).toString("base64"),
      encoding: "base64",
      sizeBytes: 6,
    });

    const invalidUtf8 = new Uint8Array([0xff, 0xfe, 0xfd]);
    expect(encodeBytesForJson(invalidUtf8)).toEqual({
      content: Buffer.from(invalidUtf8).toString("base64"),
      encoding: "base64",
      sizeBytes: 3,
    });
  });

  test("decodeFileWritePayload decodes utf8 and base64", () => {
    expect(Array.from(decodeFileWritePayload("abc", "utf8"))).toEqual([97, 98, 99]);
    expect(
      Array.from(decodeFileWritePayload(Buffer.from([1, 2, 3]).toString("base64"), "base64")),
    ).toEqual([1, 2, 3]);
  });

  test("forwards workspace location and maps command, skill, reference, and fs APIs", async () => {
    const calls: Array<{ api: string; input: unknown }> = [];

    const mockClient = {
      command: {
        list: async (input: unknown) => {
          calls.push({ api: "command.list", input });
          return {
            location: { directory: "/ws" },
            data: [{ name: "review", description: "Review changes" }, { name: "init" }],
          };
        },
      },
      skill: {
        list: async (input: unknown) => {
          calls.push({ api: "skill.list", input });
          return {
            location: { directory: "/ws" },
            data: [
              {
                id: "sk_1",
                name: "testing",
                description: "Run tests",
                autoinvoke: true,
                path: "/ws/.opencode/skills/testing/SKILL.md",
                content: "# Testing",
              },
            ],
          };
        },
      },
      reference: {
        list: async (input: unknown) => {
          calls.push({ api: "reference.list", input });
          return {
            location: { directory: "/ws" },
            data: [
              {
                name: "docs",
                path: "/ws/docs",
                description: "Local docs",
                source: { type: "local" as const, path: "/ws/docs" },
              },
              {
                name: "sdk",
                path: "/cache/sdk",
                hidden: false,
                source: {
                  type: "git" as const,
                  repository: "https://example.com/sdk.git",
                  branch: "main",
                },
              },
            ],
          };
        },
      },
      file: {
        find: async (input: unknown) => {
          calls.push({ api: "file.find", input });
          return {
            location: { directory: "/ws" },
            data: [{ path: "src/app.ts", type: "file" as const }],
          };
        },
        list: async (input: unknown) => {
          calls.push({ api: "file.list", input });
          return {
            location: { directory: "/ws" },
            data: [
              { path: "src", type: "directory" as const },
              { path: "README.md", type: "file" as const },
            ],
          };
        },
        read: async (input: unknown) => {
          calls.push({ api: "file.read", input });
          return new TextEncoder().encode("export const x = 1;\n");
        },
      },
      experimental: {
        skill: {
          file: async (input: unknown) => {
            calls.push({ api: "experimental.skill.file", input });
            return new TextEncoder().encode("# Guide");
          },
        },
        file: {
          write: async (input: unknown) => {
            calls.push({ api: "experimental.file.write", input });
            return {
              location: { directory: "/ws" },
              data: { path: "/ws/src/new.ts" },
            };
          },
        },
      },
    } as unknown as OpenCodeClient;

    expect(await listOpencodeCommands(mockClient, "/ws")).toEqual([
      { name: "review", description: "Review changes" },
      { name: "init" },
    ]);
    expect(await listOpencodeSkills(mockClient, "/ws")).toEqual([
      {
        id: "sk_1",
        name: "testing",
        description: "Run tests",
        autoinvoke: true,
        path: "/ws/.opencode/skills/testing/SKILL.md",
        content: "# Testing",
      },
    ]);
    expect(await readOpencodeSkillFile(mockClient, "sk_1", "guide.md", "/ws")).toEqual({
      path: "guide.md",
      content: "# Guide",
      encoding: "utf8",
      sizeBytes: 7,
    });
    expect(await listOpencodeReferences(mockClient, "/ws")).toEqual([
      {
        name: "docs",
        path: "/ws/docs",
        description: "Local docs",
        source: { type: "local", path: "/ws/docs" },
      },
      {
        name: "sdk",
        path: "/cache/sdk",
        hidden: false,
        source: {
          type: "git",
          repository: "https://example.com/sdk.git",
          branch: "main",
        },
      },
    ]);
    expect(
      await findOpencodeFiles(mockClient, {
        query: "app",
        type: "file",
        limit: 10,
        workspacePath: "/ws",
      }),
    ).toEqual([{ path: "src/app.ts", type: "file" }]);
    expect(await listOpencodeFiles(mockClient, { path: ".", workspacePath: "/ws" })).toEqual([
      { path: "src", type: "directory" },
      { path: "README.md", type: "file" },
    ]);
    expect(await readOpencodeFile(mockClient, "src/app.ts", "/ws")).toEqual({
      path: "src/app.ts",
      content: "export const x = 1;\n",
      encoding: "utf8",
      sizeBytes: 20,
    });
    expect(await writeOpencodeFile(mockClient, "src/new.ts", "hello", "utf8", "/ws")).toEqual({
      path: "/ws/src/new.ts",
    });

    expect(calls.map((c) => c.api)).toEqual([
      "command.list",
      "skill.list",
      "experimental.skill.file",
      "reference.list",
      "file.find",
      "file.list",
      "file.read",
      "experimental.file.write",
    ]);
    expect(calls[0]!.input).toEqual({ location: { directory: "/ws" } });
    expect(calls[2]!.input).toEqual({
      skillID: "sk_1",
      path: "guide.md",
      location: { directory: "/ws" },
    });
  });
});
