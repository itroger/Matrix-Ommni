import type {
  ChatWorkspaceSkillSummary,
  MCPToolSummary,
  OmniClient,
} from "@matrix-agent/client-sdk";
import type {
  ApprovalRequest,
  OmniHealthStatus,
  OpenCodeCommandInfo,
  OpenCodeReferenceInfo,
  OpenCodeSkillInfo,
  Session,
} from "@matrix-agent/shared-types";
import { useQuery } from "@tanstack/react-query";
import { queryKeys } from "./keys.ts";

export const HEALTH_POLL_INTERVAL_MS = 15_000;
export const APPROVALS_POLL_INTERVAL_MS = 10_000;

async function fetchLocalToken(): Promise<{ token: string | null }> {
  const res = await fetch("/api/local-token");
  if (!res.ok) return { token: null };
  const data = (await res.json()) as { token?: string | null };
  return { token: data.token ?? null };
}

export function useLocalTokenQuery() {
  return useQuery({
    queryKey: queryKeys.localToken,
    queryFn: fetchLocalToken,
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: Number.POSITIVE_INFINITY,
    retry: false,
  });
}

export function useHealthQuery(client: OmniClient, enabled: boolean) {
  return useQuery<OmniHealthStatus>({
    queryKey: queryKeys.health(client.baseUrl),
    queryFn: ({ signal }) => client.getHealth(signal),
    enabled,
    refetchInterval: HEALTH_POLL_INTERVAL_MS,
    retry: false,
  });
}

export function useApprovalsQuery(client: OmniClient, enabled: boolean) {
  return useQuery<ApprovalRequest[]>({
    queryKey: queryKeys.approvals(client.baseUrl),
    queryFn: ({ signal }) => client.listPendingApprovals(signal),
    enabled,
    refetchInterval: APPROVALS_POLL_INTERVAL_MS,
    retry: false,
  });
}

export function useSessionsQuery(client: OmniClient, enabled: boolean) {
  return useQuery<Session[]>({
    queryKey: queryKeys.sessions(client.baseUrl),
    queryFn: ({ signal }) => client.listSessions(undefined, signal),
    enabled,
    retry: false,
  });
}

export function useTelemetryQueries(
  client: OmniClient,
  enabled: boolean,
  mode: string,
  workspacePath: string,
) {
  const baseUrl = client.baseUrl;
  const mcpTools = useQuery<MCPToolSummary[]>({
    queryKey: queryKeys.mcpTools(baseUrl, mode),
    queryFn: ({ signal }) => client.listMCPTools(signal),
    enabled,
    retry: false,
  });
  const projectCommands = useQuery<OpenCodeCommandInfo[]>({
    queryKey: queryKeys.projectCommands(baseUrl, workspacePath),
    queryFn: ({ signal }) => client.listProjectCommands(workspacePath || undefined, signal),
    enabled,
    retry: false,
  });
  const projectSkills = useQuery<OpenCodeSkillInfo[]>({
    queryKey: queryKeys.projectSkills(baseUrl, workspacePath),
    queryFn: ({ signal }) => client.listProjectSkills(workspacePath || undefined, signal),
    enabled,
    retry: false,
  });
  const projectReferences = useQuery<OpenCodeReferenceInfo[]>({
    queryKey: queryKeys.projectReferences(baseUrl, workspacePath),
    queryFn: ({ signal }) => client.listProjectReferences(workspacePath || undefined, signal),
    enabled,
    retry: false,
  });
  const chatSkills = useQuery<ChatWorkspaceSkillSummary[]>({
    queryKey: queryKeys.chatSkills(baseUrl),
    queryFn: ({ signal }) => client.listChatWorkspaceSkills(signal),
    enabled,
    retry: false,
  });

  return { mcpTools, projectCommands, projectSkills, projectReferences, chatSkills };
}
