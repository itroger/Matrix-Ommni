/**
 * Central TanStack Query key factory for all web server data.
 * Keys include the server base URL so switching backend/auth contexts never
 * mixes cached responses from another server.
 */
export const queryKeys = {
  localToken: ["local-token"] as const,
  health: (baseUrl: string) => ["health", baseUrl] as const,
  approvals: (baseUrl: string) => ["approvals", baseUrl] as const,
  sessions: (baseUrl: string) => ["sessions", baseUrl] as const,
  session: (baseUrl: string, sessionId: string) => ["sessions", baseUrl, sessionId] as const,
  forms: (baseUrl: string, sessionId: string) => ["forms", baseUrl, sessionId] as const,
  telemetry: (baseUrl: string) => ["telemetry", baseUrl] as const,
  mcpTools: (baseUrl: string, mode: string) => ["telemetry", baseUrl, "mcp-tools", mode] as const,
  projectCommands: (baseUrl: string, workspacePath: string) =>
    ["telemetry", baseUrl, "project-commands", workspacePath] as const,
  projectSkills: (baseUrl: string, workspacePath: string) =>
    ["telemetry", baseUrl, "project-skills", workspacePath] as const,
  projectReferences: (baseUrl: string, workspacePath: string) =>
    ["telemetry", baseUrl, "project-references", workspacePath] as const,
  chatSkills: (baseUrl: string) => ["telemetry", baseUrl, "chat-skills"] as const,
  workspaceList: (baseUrl: string, dir?: string) =>
    ["workspace", baseUrl, "list", dir ?? ""] as const,
  projectFiles: (baseUrl: string, workspacePath: string, query: string) =>
    ["workspace", baseUrl, "project-files", workspacePath, query] as const,
  openCodeMcp: (baseUrl: string, workspacePath: string) =>
    ["opencode-mcp", baseUrl, workspacePath] as const,
  workingMemory: (baseUrl: string) => ["memory", baseUrl, "working"] as const,
  workflows: (baseUrl: string) => ["workflows", baseUrl] as const,
  ragDocuments: (baseUrl: string) => ["rag", baseUrl, "documents"] as const,
  networkAgents: (baseUrl: string) => ["network", baseUrl, "agents"] as const,
  evaluations: (baseUrl: string) => ["observability", baseUrl, "evals"] as const,
  voiceStatus: (baseUrl: string) => ["voice", baseUrl, "status"] as const,
  logsCatalog: (baseUrl: string) => ["logs", baseUrl, "catalog"] as const,
  logsTail: (baseUrl: string, stream: string, lines: number) =>
    ["logs", baseUrl, "tail", stream, lines] as const,
};
