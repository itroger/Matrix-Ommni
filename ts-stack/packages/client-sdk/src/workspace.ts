import type {
  ChatWorkspaceSkillSummary,
  ChatWorkspaceSkillsResponse,
  LogStreamSummary,
  LogsCatalog,
  LogTailResponse,
  MCPToolSummary,
  MCPToolsResponse,
  OpenCodeCommandInfo,
  OpenCodeCommandsResponse,
  OpenCodeFileReadResult,
  OpenCodeFsEntriesResponse,
  OpenCodeFsEntry,
  OpenCodeMCPServer,
  OpenCodeMCPServersResponse,
  OpenCodeReferenceInfo,
  OpenCodeReferencesResponse,
  OpenCodeSkillInfo,
  OpenCodeSkillsResponse,
  PickWorkspaceFolderResponse,
  WorkspaceListResponse,
} from "@matrix-agent/shared-types";
import { MATRIX_API, type OmniHttpContext, requestJson } from "./http.ts";

export async function listMCPTools(
  ctx: OmniHttpContext,
  signal?: AbortSignal,
): Promise<MCPToolSummary[]> {
  const data = await requestJson<MCPToolsResponse>(ctx, "listMCPTools", `${MATRIX_API}/mcp/tools`, {
    signal,
  });
  return data.tools;
}

export async function listOpenCodeMCP(
  ctx: OmniHttpContext,
  workspacePath?: string,
  signal?: AbortSignal,
): Promise<OpenCodeMCPServer[]> {
  const query = workspacePath ? `?workspace=${encodeURIComponent(workspacePath)}` : "";
  const data = await requestJson<OpenCodeMCPServersResponse>(
    ctx,
    "listOpenCodeMCP",
    `${MATRIX_API}/opencode/mcp${query}`,
    { signal },
  );
  return data.servers;
}

async function fetchCapability<T>(
  ctx: OmniHttpContext,
  path: string,
  workspace?: string,
  params = new URLSearchParams(),
  signal?: AbortSignal,
): Promise<T> {
  if (workspace) params.set("workspace", workspace);
  return requestJson<T>(ctx, `Matrix ${path}`, `${MATRIX_API}/capabilities/${path}?${params}`, {
    signal,
  });
}

export async function listProjectCommands(
  ctx: OmniHttpContext,
  workspace?: string,
  signal?: AbortSignal,
): Promise<OpenCodeCommandInfo[]> {
  if (!workspace) return [];
  const data = await fetchCapability<OpenCodeCommandsResponse>(
    ctx,
    "commands",
    workspace,
    new URLSearchParams(),
    signal,
  );
  return data.commands;
}

export async function listProjectSkills(
  ctx: OmniHttpContext,
  workspace?: string,
  signal?: AbortSignal,
): Promise<OpenCodeSkillInfo[]> {
  if (!workspace) return [];
  const data = await fetchCapability<OpenCodeSkillsResponse>(
    ctx,
    "skills",
    workspace,
    new URLSearchParams(),
    signal,
  );
  return data.skills;
}

export async function listProjectReferences(
  ctx: OmniHttpContext,
  workspace?: string,
  signal?: AbortSignal,
): Promise<OpenCodeReferenceInfo[]> {
  if (!workspace) return [];
  const data = await fetchCapability<OpenCodeReferencesResponse>(
    ctx,
    "references",
    workspace,
    new URLSearchParams(),
    signal,
  );
  return data.references;
}

export async function readProjectSkillFile(
  ctx: OmniHttpContext,
  id: string,
  path: string,
  workspace: string,
  signal?: AbortSignal,
): Promise<OpenCodeFileReadResult> {
  return fetchCapability<OpenCodeFileReadResult>(
    ctx,
    `skills/${encodeURIComponent(id)}/file`,
    workspace,
    new URLSearchParams({ path }),
    signal,
  );
}

export async function findProjectFiles(
  ctx: OmniHttpContext,
  options: { workspacePath?: string; query: string; limit?: number },
  signal?: AbortSignal,
): Promise<OpenCodeFsEntry[]> {
  if (!options.workspacePath) return [];
  const params = new URLSearchParams({ query: options.query });
  if (options.limit) params.set("limit", String(options.limit));
  const data = await fetchCapability<OpenCodeFsEntriesResponse>(
    ctx,
    "fs/find",
    options.workspacePath,
    params,
    signal,
  );
  return data.entries;
}

export async function listProjectFiles(
  ctx: OmniHttpContext,
  options: {
    workspacePath?: string;
    path?: string;
    type?: "file" | "directory";
    limit?: number;
  },
  signal?: AbortSignal,
): Promise<OpenCodeFsEntry[]> {
  if (!options.workspacePath) return [];
  const params = new URLSearchParams();
  if (options.path) params.set("path", options.path);
  if (options.type) params.set("type", options.type);
  if (options.limit !== undefined) params.set("limit", String(options.limit));
  const data = await fetchCapability<OpenCodeFsEntriesResponse>(
    ctx,
    "fs/list",
    options.workspacePath,
    params,
    signal,
  );
  return data.entries;
}

export async function listChatWorkspaceSkills(
  ctx: OmniHttpContext,
  signal?: AbortSignal,
): Promise<ChatWorkspaceSkillSummary[]> {
  const data = await requestJson<ChatWorkspaceSkillsResponse>(
    ctx,
    "listChatWorkspaceSkills",
    `${MATRIX_API}/chat/workspace/skills`,
    { signal },
  );
  return data.skills ?? [];
}

export async function listWorkspaces(
  ctx: OmniHttpContext,
  dir?: string,
  signal?: AbortSignal,
): Promise<WorkspaceListResponse> {
  const query = dir ? `?dir=${encodeURIComponent(dir)}` : "";
  return requestJson<WorkspaceListResponse>(
    ctx,
    "listWorkspaces",
    `${MATRIX_API}/workspaces${query}`,
    { signal },
  );
}

export async function pickWorkspaceFolder(
  ctx: OmniHttpContext,
  signal?: AbortSignal,
): Promise<PickWorkspaceFolderResponse> {
  return requestJson(ctx, "pickWorkspaceFolder", `${MATRIX_API}/workspaces/pick`, {
    method: "POST",
    includeErrorBody: true,
    signal,
  });
}

export async function getLogsCatalog(
  ctx: OmniHttpContext,
  signal?: AbortSignal,
): Promise<LogsCatalog> {
  return requestJson<LogsCatalog>(ctx, "getLogsCatalog", `${MATRIX_API}/logs`, { signal });
}

export async function getLogTail(
  ctx: OmniHttpContext,
  stream: LogStreamSummary["id"],
  lines = 500,
  signal?: AbortSignal,
): Promise<LogTailResponse> {
  return requestJson<LogTailResponse>(
    ctx,
    "getLogTail",
    `${MATRIX_API}/logs/tail?stream=${stream}&lines=${lines}`,
    { signal },
  );
}
