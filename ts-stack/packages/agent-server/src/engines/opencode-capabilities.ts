import type { OpenCodeClient } from "@opencode/client";
import type {
  OpenCodeCommandInfo,
  OpenCodeFileReadResult,
  OpenCodeFsEntry,
  OpenCodeFsWriteResult,
  OpenCodeReferenceInfo,
  OpenCodeSkillInfo,
} from "@matrix-agent/shared-types";

const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

/**
 * Encodes raw file bytes returned by OpenCode (`fs.read` / `skill.file`) into
 * UTF-8 text when valid and NUL-free, otherwise base64.
 */
export function encodeBytesForJson(bytes: Uint8Array): {
  content: string;
  encoding: "utf8" | "base64";
  sizeBytes: number;
} {
  const sizeBytes = bytes.byteLength;
  if (!bytes.includes(0)) {
    try {
      const text = utf8Decoder.decode(bytes);
      return { content: text, encoding: "utf8", sizeBytes };
    } catch {
      // Fall through to base64 for non-UTF-8 binary payloads.
    }
  }
  return {
    content: Buffer.from(bytes).toString("base64"),
    encoding: "base64",
    sizeBytes,
  };
}

/** Decodes a JSON file write payload into raw bytes for OpenCode `fs.write`. */
export function decodeFileWritePayload(
  content: string,
  encoding: "utf8" | "base64",
): Uint8Array {
  return new Uint8Array(Buffer.from(content, encoding === "base64" ? "base64" : "utf8"));
}

function locationInput(workspacePath?: string): { location: { directory: string } } | Record<string, never> {
  return workspacePath ? { location: { directory: workspacePath } } : {};
}

export async function listOpencodeCommands(
  client: OpenCodeClient,
  workspacePath?: string,
): Promise<OpenCodeCommandInfo[]> {
  const result = await client.command.list(locationInput(workspacePath));
  return result.data.map((cmd) => ({
    name: cmd.name,
    ...(cmd.description !== undefined ? { description: cmd.description } : {}),
  }));
}

export async function listOpencodeSkills(
  client: OpenCodeClient,
  workspacePath?: string,
): Promise<OpenCodeSkillInfo[]> {
  // OpenCode may return an empty list while it indexes a newly opened
  // location. Retry discovery only, never the skill execution itself.
  const input = locationInput(workspacePath);
  let result = await client.skill.list(input);
  if (workspacePath && !result.data.length) {
    // The first update may contain only built-ins; allow project indexing too.
    await new Promise(resolve => setTimeout(resolve, 500));
    result = await client.skill.list(input);
  }
  return result.data.map((skill) => ({
    id: skill.id,
    name: skill.name,
    ...(skill.description !== undefined ? { description: skill.description } : {}),
    ...(skill.autoinvoke !== undefined ? { autoinvoke: skill.autoinvoke } : {}),
    path: skill.path,
    content: skill.content,
  }));
}

export async function readOpencodeSkillFile(
  client: OpenCodeClient,
  skillId: string,
  path: string,
  workspacePath?: string,
): Promise<OpenCodeFileReadResult> {
  const bytes = await client.experimental.skill.file({
    skillID: skillId,
    path,
    ...locationInput(workspacePath),
  });
  return {
    path,
    ...encodeBytesForJson(bytes),
  };
}

export async function listOpencodeReferences(
  client: OpenCodeClient,
  workspacePath?: string,
): Promise<OpenCodeReferenceInfo[]> {
  const result = await client.reference.list(locationInput(workspacePath));
  return result.data.map((ref) => ({
    name: ref.name,
    path: ref.path,
    ...(ref.description !== undefined ? { description: ref.description } : {}),
    ...(ref.hidden !== undefined ? { hidden: ref.hidden } : {}),
    source:
      ref.source.type === "local"
        ? { type: "local", path: ref.source.path }
        : {
            type: "git",
            repository: ref.source.repository,
            ...(ref.source.branch !== undefined ? { branch: ref.source.branch } : {}),
          },
  }));
}

export async function findOpencodeFiles(
  client: OpenCodeClient,
  options: {
    query: string;
    type?: "file" | "directory";
    limit?: number;
    workspacePath?: string;
  },
): Promise<OpenCodeFsEntry[]> {
  const result = await client.file.find({
    query: options.query,
    ...(options.type ? { type: options.type } : {}),
    ...(options.limit !== undefined ? { limit: options.limit } : {}),
    ...locationInput(options.workspacePath),
  });
  return result.data.map((entry) => ({
    path: entry.path,
    type: entry.type,
  }));
}

export async function listOpencodeFiles(
  client: OpenCodeClient,
  options?: {
    path?: string;
    workspacePath?: string;
  },
): Promise<OpenCodeFsEntry[]> {
  const result = await client.file.list({
    ...(options?.path ? { path: options.path } : {}),
    ...locationInput(options?.workspacePath),
  });
  return result.data.map((entry) => ({
    path: entry.path,
    type: entry.type,
  }));
}

export async function readOpencodeFile(
  client: OpenCodeClient,
  path: string,
  workspacePath?: string,
): Promise<OpenCodeFileReadResult> {
  const bytes = await client.file.read({
    path,
    ...locationInput(workspacePath),
  });
  return {
    path,
    ...encodeBytesForJson(bytes),
  };
}

export async function writeOpencodeFile(
  client: OpenCodeClient,
  path: string,
  content: string,
  encoding: "utf8" | "base64",
  workspacePath?: string,
): Promise<OpenCodeFsWriteResult> {
  const result = await client.experimental.file.write({
    path,
    payload: decodeFileWritePayload(content, encoding),
    ...locationInput(workspacePath),
  });
  return {
    path: result.data.path,
  };
}
