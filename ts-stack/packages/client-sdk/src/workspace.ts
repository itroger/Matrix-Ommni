import type {
  OpenCodeCommandInfo,
  OpenCodeFileReadResult,
  OpenCodeFsEntry,
  OpenCodeReferenceInfo,
  OpenCodeSkillInfo,
  WorkspaceListResponse,
} from "@matrix-agent/shared-types";
import { MATRIX_API, requestJson, type OmniHttpContext } from "./http.ts";

export interface ChatWorkspaceSkillSummary {
  name: string;
  description: string;
  source: "inline" | "workspace";
  path?: string;
}

export interface MCPToolSummary {
  name: string;
  serverId: string;
  description: string;
  riskLevel: string;
  inputSchema: Record<string, unknown>;
}

export interface OpenCodeMCPServer {
  name: string;
  title?: string;
  status: string;
}

export interface LogStreamSummary {
  id: "combined" | "stdout" | "stderr";
  file: string;
  sizeBytes: number;
  modifiedAt: string;
}

export interface LogsCatalog {
  dir: string;
  streams: LogStreamSummary[];
}

export interface LogTailResponse {
  stream: string;
  file: string;
  sizeBytes: number;
  truncated: boolean;
  lines: number;
  content: string;
}

export async function listMCPTools(
  ctx: OmniHttpContext,
  signal?: AbortSignal,
): Promise<MCPToolSummary[]> {
  const data = await requestJson<{ tools: MCPToolSummary[] }>(
    ctx,
    "listMCPTools",
    `${MATRIX_API}/mcp/tools`,
    { signal },
  );
  return data.tools;
}

export async function listOpenCodeMCP(
  ctx: OmniHttpContext,
  workspacePath?: string,
  signal?: AbortSignal,
): Promise<OpenCodeMCPServer[]> {
  const query = workspacePath ? `?workspace=${encodeURIComponent(workspacePath)}` : "";
  const data = await requestJson<{ servers: OpenCodeMCPServer[] }>(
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
  return requestJson<T>(
    ctx,
    `Matrix ${path}`,
    `${MATRIX_API}/capabilities/${path}?${params}`,
    { signal },
  );
}

export async function listProjectCommands(
  ctx: OmniHttpContext,
  workspace?: string,
  signal?: AbortSignal,
): Promise<OpenCodeCommandInfo[]> {
  if (!workspace) return [];
  const data = await fetchCapability<{ commands: OpenCodeCommandInfo[] }>(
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
  const data = await fetchCapability<{ skills: OpenCodeSkillInfo[] }>(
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
  const data = await fetchCapability<{ references: OpenCodeReferenceInfo[] }>(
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
  const data = await fetchCapability<{ entries: OpenCodeFsEntry[] }>(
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
  const data = await fetchCapability<{ entries: OpenCodeFsEntry[] }>(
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
  const data = await requestJson<{ skills: ChatWorkspaceSkillSummary[] }>(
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
): Promise<{ path: string | null; cancelled: boolean }> {
  return requestJson(
    ctx,
    "pickWorkspaceFolder",
    `${MATRIX_API}/workspaces/pick`,
    { method: "POST", includeErrorBody: true, signal },
  );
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
