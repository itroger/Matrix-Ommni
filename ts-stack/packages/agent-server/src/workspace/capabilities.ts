import { readdir, readFile, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { OpenCodeReferenceInfo, OpenCodeSkillInfo } from "@matrix-agent/shared-types";
import { checkedFile } from "./coding-policy.ts";

const validName = /^[\p{L}\p{N}_][\p{L}\p{N}_.-]{0,79}$/u;
const paths = {
  commands: [".matrix/commands", ".opencode/commands"],
  skills: [".matrix/skills", "skills", ".agents/skills", ".mastra/skills", ".opencode/skills"],
};

async function readDocument(root: string, path: string) {
  const file = checkedFile(root, path);
  const info = await stat(file);
  if (!info.isFile() || info.size > 65536) throw new Error("Invalid capability document");
  return readFile(file, "utf8");
}

// Earlier directories win. Never evaluate shell substitutions or import plugins.
export async function discover(root: string, kind: keyof typeof paths) {
  const items = new Map<string, OpenCodeSkillInfo>();
  let remaining = 2 ** 20;
  for (const directory of paths[kind]) {
    let names: string[];
    try {
      names = (await readdir(checkedFile(root, directory))).sort();
    } catch {
      continue;
    }
    for (const entry of names.slice(0, 256)) {
      if (kind === "commands" && !entry.endsWith(".md")) continue;
      const fallback = kind === "commands" ? entry.slice(0, -3) : entry;
      if (!validName.test(fallback)) continue;
      const path = join(directory, entry, ...(kind === "skills" ? ["SKILL.md"] : []));
      try {
        const text = await readDocument(root, path);
        remaining -= Buffer.byteLength(text);
        if (remaining < 0) return [...items.values()];
        const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
        const meta = (header ? Bun.YAML.parse(header[1]!) : {}) as Record<string, unknown>;
        const name = typeof meta?.name === "string" ? meta.name : fallback;
        const content = text.slice(header?.[0].length ?? 0).trim();
        if (!content || !validName.test(name) || items.has(name)) continue;
        if (kind === "commands" && name === "skill") continue;
        items.set(name, {
          id: name,
          name,
          path,
          content,
          description: typeof meta?.description === "string" ? meta.description : undefined,
        });
      } catch {
        /* Ignore malformed, protected and missing entries independently. */
      }
    }
  }
  return [...items.values()];
}

export async function references(root: string) {
  const items = new Map<string, OpenCodeReferenceInfo>();
  try {
    const data = JSON.parse(await readDocument(root, ".matrix/references.json"));
    if (!Array.isArray(data)) return [];
    for (const ref of data.slice(0, 256)) {
      if (
        typeof ref?.name !== "string" ||
        !validName.test(ref.name) ||
        typeof ref.path !== "string"
      )
        continue;
      try {
        const info = await stat(checkedFile(root, ref.path));
        if (!info.isDirectory() && !info.isFile()) continue;
        items.set(ref.name, {
          name: ref.name,
          path: ref.path,
          hidden: ref.hidden === true,
          description: typeof ref.description === "string" ? ref.description : undefined,
          source: { type: "local", path: ref.path },
        });
      } catch {}
    }
  } catch {
    /* The project manifest is optional. */
  }
  return [...items.values()];
}

export async function skillFile(root: string, id: string, path: string) {
  const skill = (await discover(root, "skills")).find((item) => item.id === id);
  if (!skill || path.split(/[\\/]/).some((part) => !part || part === ".." || part === ".")) return;
  const file = checkedFile(root, join(dirname(skill.path), path));
  const info = await stat(file);
  if (info.isFile() && info.size <= 1024 * 1024) return readFile(file);
}

// Keep project-authored material at user priority and outside the system prompt.
export async function expandCapabilities(root: string, text: string) {
  const context: string[] = [];
  const command = /^\/([^\s]+)(?:\s+([\s\S]*))?$/.exec(text);
  if (command && command[1] !== "skill") {
    const item = (await discover(root, "commands")).find((c) => c.name === command[1]);
    if (item) {
      const args = command[2] ?? "";
      const count = item.content.split("$ARGUMENTS").length - 1;
      if (item.content.length + count * (args.length - "$ARGUMENTS".length) > 65536) {
        throw new Error("Expanded project command exceeds 65536 characters");
      }
      context.push(item.content.replaceAll("$ARGUMENTS", () => args));
    }
  }
  const ids = new Set(Array.from(text.matchAll(/(?:^|\s)\/skill\s+([^\s]+)/g), (m) => m[1]));
  if (ids.size) {
    for (const skill of await discover(root, "skills")) {
      if (ids.has(skill.id)) context.push(skill.path + "\n" + skill.content);
    }
  }
  if (text.includes("@")) {
    const tokens = new Set(text.split(/\s+/));
    for (const ref of await references(root)) {
      if (!ref.hidden && tokens.has("@" + ref.name))
        context.push("@" + ref.name + " = " + ref.path);
    }
  }
  return context.length
    ? text + "\n\n[Matrix workspace context]\n" + context.join("\n\n").slice(0, 65536)
    : text;
}
