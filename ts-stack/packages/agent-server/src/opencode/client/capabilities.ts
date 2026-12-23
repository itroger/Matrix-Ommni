import type {
  OpenCodeCommandInfo,
  OpenCodeFileReadResult,
  OpenCodeFsEntry,
  OpenCodeFsWriteResult,
  OpenCodeReferenceInfo,
  OpenCodeSkillInfo,
} from "@matrix-agent/shared-types";
import { filterWorkspaceEntries } from "../../mastra/workspace/coding-policy.ts";
import { encodeBytesForJson } from "../../mastra/workspace/file-encoding.ts";
import type { ModelRef, OpenCodeClient } from "./sdk.ts";

/** Applies Matrix's path/sensitive-file policy and API limit to fs results. */
export function finalizeOpencodeFsEntries(
  entries: OpenCodeFsEntry[],
  options: {
    type?: OpenCodeFsEntry["type"];
    limit?: number;
    workspacePath?: string;
  },
): OpenCodeFsEntry[] {
  const scoped = options.workspacePath
    ? filterWorkspaceEntries(options.workspacePath, entries)
    : entries;
  const typed = options.type ? scoped.filter((entry) => entry.type === options.type) : scoped;
  return options.limit !== undefined ? typed.slice(0, options.limit) : typed;
}

export async function listOpencodeMcpServers(
  client: OpenCodeClient,
  workspacePath?: string,
): Promise<Array<{ name: string; title?: string; status: string }>> {
  const result = await client.mcp.list(locationInput(workspacePath));
  return result.data.map((server) => ({
    name: server.name,
    ...(server.title ? { title: server.title } : {}),
    status: server.status.status,
  }));
}

/** Decodes a JSON file write payload into raw bytes for OpenCode `fs.write`. */
export function decodeFileWritePayload(content: string, encoding: "utf8" | "base64"): Uint8Array {
  return new Uint8Array(Buffer.from(content, encoding === "base64" ? "base64" : "utf8"));
}

function locationInput(
  workspacePath?: string,
): { location: { directory: string } } | Record<string, never> {
  return workspacePath ? { location: { directory: workspacePath } } : {};
}

// OpenCode watches its config asynchronously. Only retry discovery, never
// interrupt the shared service or resubmit the user's command.
export async function waitForOpencodeModel(
  models: Pick<OpenCodeClient["model"], "list">,
  model: ModelRef,
  directory: string,
): Promise<void> {
  const signal = AbortSignal.timeout(5000);
  for (const delay of [100, 150, 250, 500, 1000, 1500]) {
    await new Promise((resolve) => setTimeout(resolve, delay));
    signal.throwIfAborted();
    const { data } = await models.list({ location: { directory } }, { signal });
    if (data.some(({ providerID, id }) => providerID === model.providerID && id === model.id))
      return;
  }
  throw new Error(
    `OpenCode model not available after config update: ${model.providerID}/${model.id}`,
  );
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
    await new Promise((resolve) => setTimeout(resolve, 500));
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
