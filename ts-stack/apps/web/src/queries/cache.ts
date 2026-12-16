import type { ApprovalRequest, FormRequest, Session } from "@matrix-agent/shared-types";
import type { QueryClient } from "@tanstack/react-query";
import { queryKeys } from "./keys.ts";

/** Upsert a session into the cached sessions list (keeps SSE/mutations coherent). */
export function upsertCachedSession(
  queryClient: QueryClient,
  baseUrl: string,
  session: Session,
): void {
  queryClient.setQueryData<Session[]>(queryKeys.sessions(baseUrl), (current) => {
    const list = current ?? [];
    return list.some((item) => item.id === session.id)
      ? list.map((item) => (item.id === session.id ? session : item))
      : [session, ...list];
  });
}

export function updateCachedSession(
  queryClient: QueryClient,
  baseUrl: string,
  sessionId: string,
  updater: (session: Session) => Session,
): void {
  queryClient.setQueryData<Session[]>(queryKeys.sessions(baseUrl), (current) =>
    current?.map((item) => (item.id === sessionId ? updater(item) : item)),
  );
}

export function removeCachedSession(
  queryClient: QueryClient,
  baseUrl: string,
  sessionId: string,
): void {
  queryClient.setQueryData<Session[]>(queryKeys.sessions(baseUrl), (current) =>
    current?.filter((item) => item.id !== sessionId),
  );
  queryClient.removeQueries({ queryKey: queryKeys.session(baseUrl, sessionId) });
  queryClient.removeQueries({ queryKey: queryKeys.forms(baseUrl, sessionId) });
}

export function setCachedApprovals(
  queryClient: QueryClient,
  baseUrl: string,
  approvals: ApprovalRequest[],
): void {
  queryClient.setQueryData(queryKeys.approvals(baseUrl), approvals);
}

export function removeCachedApproval(
  queryClient: QueryClient,
  baseUrl: string,
  approvalId: string,
): void {
  queryClient.setQueryData<ApprovalRequest[]>(queryKeys.approvals(baseUrl), (current) =>
    current?.filter((approval) => approval.id !== approvalId),
  );
}

export function setCachedForms(
  queryClient: QueryClient,
  baseUrl: string,
  sessionId: string,
  forms: FormRequest[],
): void {
  queryClient.setQueryData(queryKeys.forms(baseUrl, sessionId), forms);
}
