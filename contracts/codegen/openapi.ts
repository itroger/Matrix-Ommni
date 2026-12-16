/**
 * contracts/codegen/openapi.ts
 *
 * Builds the OpenAPI 3.1 document consumed by Swift OpenAPI Generator from the
 * JSON Schema contracts in contracts/schemas/ plus the Matrix REST endpoint
 * table. Endpoint request/response schemas that are not part of the shared
 * JSON Schema registry are declared here alongside the paths that use them.
 */

type Schema = Record<string, any>;

export interface OpenAPIArtifacts {
  document: Record<string, any>;
  swiftTypeOverrides: Record<string, string>;
}

const str = (): Schema => ({ type: "string" });
const bool = (): Schema => ({ type: "boolean" });
const int = (): Schema => ({ type: "integer" });
const obj = (properties: Record<string, Schema>, required: string[] = []): Schema => ({
  type: "object",
  properties,
  ...(required.length ? { required } : {}),
});
const ref = (name: string): Schema => ({ $ref: `#/components/schemas/${name}` });
const arr = (name: string): Schema => ({ type: "array", items: ref(name) });

const jsonContent = (schemaName: string) => ({
  "application/json": {
    schema: ref(schemaName),
  },
});

const jsonResponse = (schemaName: string, description = "OK") => ({
  description,
  content: jsonContent(schemaName),
});

const emptyResponse = (description = "OK") => ({ description });

type Parameter = {
  name: string;
  in: "path" | "query" | "header";
  required?: boolean;
  schema: Schema;
  description?: string;
};

const pathParam = (name: string, description?: string): Parameter => ({
  name,
  in: "path",
  required: true,
  schema: str(),
  ...(description ? { description } : {}),
});

const queryParam = (
  name: string,
  schema: Schema = str(),
  required = false,
  description?: string,
): Parameter => ({
  name,
  in: "query",
  required,
  schema,
  ...(description ? { description } : {}),
});

const headerParam = (name: string, description?: string): Parameter => ({
  name,
  in: "header",
  required: false,
  schema: str(),
  ...(description ? { description } : {}),
});

/** Swift types already declared in AgentCoreKit (handwritten or JSON Schema codegen). */
const HANDWRITTEN_SWIFT_TYPES: Record<string, string> = {
  LogStreamSummary: "LogStreamSummary",
  LogsCatalog: "LogsCatalog",
  LogTailResponse: "LogTailResponse",
  MCPToolSummary: "MCPToolSummary",
  OpenCodeMCPServer: "OpenCodeMCPServer",
  OpenCodeCommandInfo: "OpenCodeCommandInfo",
  OpenCodeSkillInfo: "OpenCodeSkillInfo",
  ChatWorkspaceSkillSummary: "ChatWorkspaceSkillSummary",
  OpenCodeReferenceSource: "OpenCodeReferenceSource",
  OpenCodeReferenceInfo: "OpenCodeReferenceInfo",
  OpenCodeFsEntry: "OpenCodeFsEntry",
  OpenCodeFileReadResult: "OpenCodeFileReadResult",
  OpenCodeFsWriteResult: "OpenCodeFsWriteResult",
  SessionCommandResponse: "SessionCommandResponse",
  SessionSkillResponse: "SessionSkillResponse",
};

const NESTED_SWIFT_TYPES: Record<string, string> = {
  AnyJSON: "JSONValue",
  OmniHealthServiceFlag: "OmniHealthStatus.ServiceFlag",
  OmniHealthMlxFlag: "OmniHealthStatus.MlxFlag",
  OmniHealthCloudFlag: "OmniHealthStatus.CloudFlag",
  OmniHealthImageGenFlag: "OmniHealthStatus.ImageGenFlag",
  OmniHealthMlxModel: "OmniHealthStatus.MlxModel",
  OmniHealthEmbeddingFlag: "OmniHealthStatus.EmbeddingFlag",
  OmniHealthMlxQueue: "OmniHealthStatus.MlxQueue",
  OmniHealthServices: "OmniHealthStatus.Services",
};

/** Component schemas that do not exist in the shared JSON Schema registry. */
const EXTRA_SCHEMAS: Record<string, Schema> = {
  // ---- Handwritten Swift wire types (Contracts.swift) ----
  LogStreamSummary: obj(
    { id: str(), file: str(), sizeBytes: int(), modifiedAt: str() },
    ["id", "file", "sizeBytes", "modifiedAt"],
  ),
  LogsCatalog: obj({ dir: str(), streams: arr("LogStreamSummary") }, ["dir", "streams"]),
  LogTailResponse: obj(
    {
      stream: str(),
      file: str(),
      sizeBytes: int(),
      truncated: bool(),
      lines: int(),
      content: str(),
    },
    ["stream", "file", "sizeBytes", "truncated", "lines", "content"],
  ),
  MCPToolSummary: obj(
    { name: str(), serverId: str(), description: str(), riskLevel: str() },
    ["name", "serverId", "description", "riskLevel"],
  ),
  OpenCodeMCPServer: obj({ name: str(), title: str(), status: str() }, ["name", "status"]),
  OpenCodeCommandInfo: obj({ name: str(), description: str() }, ["name"]),
  OpenCodeSkillInfo: obj(
    {
      id: str(),
      name: str(),
      description: str(),
      autoinvoke: bool(),
      path: str(),
      content: str(),
    },
    ["id", "name", "path", "content"],
  ),
  ChatWorkspaceSkillSummary: obj(
    { name: str(), description: str(), source: str(), path: str() },
    ["name", "description", "source"],
  ),
  OpenCodeReferenceSource: {
    oneOf: [
      obj({ type: { const: "local" }, path: str() }, ["type", "path"]),
      obj(
        { type: { const: "git" }, repository: str(), branch: str() },
        ["type", "repository"],
      ),
    ],
  },
  OpenCodeReferenceInfo: obj(
    {
      name: str(),
      path: str(),
      description: str(),
      hidden: bool(),
      source: ref("OpenCodeReferenceSource"),
    },
    ["name", "path", "source"],
  ),
  OpenCodeFsEntry: obj(
    { path: str(), type: { type: "string", enum: ["file", "directory"] } },
    ["path", "type"],
  ),
  OpenCodeFileReadResult: obj(
    {
      path: str(),
      content: str(),
      encoding: { type: "string", enum: ["utf8", "base64"] },
      sizeBytes: { type: "integer", minimum: 0 },
    },
    ["path", "content", "encoding", "sizeBytes"],
  ),
  OpenCodeFsWriteRequest: obj(
    {
      workspace: str(),
      path: str(),
      content: str(),
      encoding: str(),
    },
    ["path", "content"],
  ),
  OpenCodeFsWriteResult: obj({ path: str() }, ["path"]),
  SessionCommandRequest: obj(
    {
      name: str(),
      text: str(),
      platform: ref("ClientPlatform"),
      modelTier: ref("ModelTier"),
      localModelId: str(),
    },
    ["name", "text", "platform"],
  ),
  SessionCommandResponse: obj(
    {
      accepted: bool(),
      messageId: str(),
      mode: ref("InteractionMode"),
      command: str(),
    },
    ["accepted", "messageId", "mode", "command"],
  ),
  SessionSkillRequest: obj(
    {
      id: str(),
      resume: bool(),
      platform: ref("ClientPlatform"),
      modelTier: ref("ModelTier"),
      localModelId: str(),
    },
    ["id"],
  ),
  SessionSkillResponse: obj(
    {
      activated: bool(),
      skillId: str(),
      sessionId: str(),
      accepted: bool(),
      messageId: str(),
      opencodeSessionId: str(),
    },
    ["activated", "skillId", "sessionId"],
  ),

  // ---- Response/request wrappers used by the Swift HTTP client ----
  SessionsResponse: obj({ sessions: arr("Session") }, ["sessions"]),
  SessionResponse: obj({ session: ref("Session") }, ["session"]),
  SessionDetailResponse: obj(
    {
      session: ref("Session"),
      messages: arr("Message"),
      activeStream: ref("ActiveStreamSnapshot"),
      queuedTurns: arr("QueuedTurnSnapshot"),
    },
    ["session", "messages"],
  ),
  SendMessageResponse: obj(
    { accepted: bool(), messageId: str(), deduplicated: bool() },
    ["accepted", "messageId"],
  ),
  AbortRequest: obj({ messageId: str() }),
  PendingApprovalsResponse: obj({ approvals: arr("ApprovalRequest") }, ["approvals"]),
  ApprovalDecisionResponse: obj({ approval: ref("ApprovalRequest") }, ["approval"]),
  MCPToolsResponse: obj({ tools: arr("MCPToolSummary") }, ["tools"]),
  OpenCodeMCPServersResponse: obj({ servers: arr("OpenCodeMCPServer") }, ["servers"]),
  CommandsResponse: obj({ commands: arr("OpenCodeCommandInfo") }, ["commands"]),
  ProjectSkillsResponse: obj({ skills: arr("OpenCodeSkillInfo") }, ["skills"]),
  ChatWorkspaceSkillsResponse: obj(
    { skills: arr("ChatWorkspaceSkillSummary") },
    ["skills"],
  ),
  ReferencesResponse: obj({ references: arr("OpenCodeReferenceInfo") }, ["references"]),
  FsEntriesResponse: obj({ entries: arr("OpenCodeFsEntry") }, ["entries"]),
  FormsResponse: obj({ forms: arr("FormRequest") }, ["forms"]),

  // ---- Mastra native memory/workflows/RAG/network/evals/telemetry ----
  WorkingMemoryResponse: obj({ workingMemory: str() }),
  UpdateWorkingMemoryRequest: obj(
    { workingMemory: str(), resourceId: str() },
    ["workingMemory", "resourceId"],
  ),
  SearchMemoryResponse: obj({ results: arr("MemorySearchHit") }),
  WorkflowInfo: obj({ name: str(), description: str() }),
  WorkflowCatalog: { type: "object", additionalProperties: ref("WorkflowInfo") },
  CreateWorkflowRunRequest: { type: "object", properties: {} },
  CreateWorkflowRunResponse: obj({ runId: str() }, ["runId"]),
  WorkflowInputData: obj({ modelTier: ref("ModelTier"), workspacePath: str() }, ["modelTier"]),
  WorkflowStartRequest: obj({ inputData: ref("WorkflowInputData") }, ["inputData"]),
  WorkflowResumeData: obj({ approved: bool(), customTitle: str() }, ["approved"]),
  WorkflowResumeRequest: obj({ step: str(), resumeData: ref("WorkflowResumeData") }, [
    "step",
    "resumeData",
  ]),
  WorkflowRunResponse: obj({
    runId: str(),
    status: str(),
    result: ref("WorkflowRunOutput"),
    payload: ref("WorkflowSuspendPayload"),
    error: str(),
  }),
  RagDocumentsResponse: obj(
    { stats: ref("RagStats"), documents: arr("RagDocumentSummary") },
    ["stats", "documents"],
  ),
  RagQueryResponse: obj({ results: arr("RagSearchHit") }, ["results"]),
  RagIngestResponse: {
    oneOf: [ref("RagIngestPathResult"), ref("RagIngestTextResult")],
  },
  NetworkAgentsResponse: obj({ networkName: str(), agents: arr("SpecialistAgentInfo") }, [
    "agents",
  ]),
  ObservabilitySummaryResponse: obj({
    serviceName: str(),
    otelEnabled: bool(),
    otlpEndpoint: str(),
  }),
  ObservabilityTracesResponse: obj({ spans: arr("TelemetrySpanRecord") }),
};

type OperationSpec = {
  operationId: string;
  method: "get" | "post" | "patch" | "delete" | "put";
  path: string;
  parameters?: Parameter[];
  requestBody?: { schema: string; required?: boolean };
  responses: Record<string, Schema>;
};

const operations: OperationSpec[] = [
  // ---- Core: health, sessions, messages, approvals, forms ----
  {
    operationId: "getHealth",
    method: "get",
    path: "/health",
    responses: { "200": jsonResponse("OmniHealthStatus") },
  },
  {
    operationId: "listSessions",
    method: "get",
    path: "/api/mastra/matrix/sessions",
    parameters: [queryParam("mode")],
    responses: { "200": jsonResponse("SessionsResponse") },
  },
  {
    operationId: "getSession",
    method: "get",
    path: "/api/mastra/matrix/sessions/{sessionId}",
    parameters: [pathParam("sessionId")],
    responses: { "200": jsonResponse("SessionDetailResponse") },
  },
  {
    operationId: "createSession",
    method: "post",
    path: "/api/mastra/matrix/sessions",
    requestBody: { schema: "CreateSessionRequest", required: true },
    responses: { "201": jsonResponse("SessionResponse", "Created") },
  },
  {
    operationId: "updateSession",
    method: "patch",
    path: "/api/mastra/matrix/sessions/{sessionId}",
    parameters: [pathParam("sessionId")],
    requestBody: { schema: "UpdateSessionRequest", required: true },
    responses: { "200": jsonResponse("SessionResponse") },
  },
  {
    operationId: "deleteSession",
    method: "delete",
    path: "/api/mastra/matrix/sessions/{sessionId}",
    parameters: [pathParam("sessionId")],
    responses: { "200": emptyResponse() },
  },
  {
    operationId: "sendMessage",
    method: "post",
    path: "/api/mastra/matrix/sessions/{sessionId}/messages",
    parameters: [
      pathParam("sessionId"),
      headerParam("Idempotency-Key", "Client-generated idempotency key."),
    ],
    requestBody: { schema: "SendMessageRequest", required: true },
    responses: {
      "200": jsonResponse("SendMessageResponse"),
      "202": jsonResponse("SendMessageResponse", "Accepted"),
    },
  },
  {
    operationId: "abortSession",
    method: "post",
    path: "/api/mastra/matrix/sessions/{sessionId}/abort",
    parameters: [pathParam("sessionId")],
    requestBody: { schema: "AbortRequest", required: false },
    responses: { "200": emptyResponse() },
  },
  {
    operationId: "truncateSession",
    method: "post",
    path: "/api/mastra/matrix/sessions/{sessionId}/truncate",
    parameters: [pathParam("sessionId")],
    requestBody: { schema: "TruncateSessionRequest", required: true },
    responses: { "200": emptyResponse() },
  },
  {
    operationId: "runSessionCommand",
    method: "post",
    path: "/api/mastra/matrix/sessions/{sessionId}/command",
    parameters: [pathParam("sessionId")],
    requestBody: { schema: "SessionCommandRequest", required: true },
    responses: {
      "200": jsonResponse("SessionCommandResponse"),
      "202": jsonResponse("SessionCommandResponse", "Accepted"),
    },
  },
  {
    operationId: "activateSessionSkill",
    method: "post",
    path: "/api/mastra/matrix/sessions/{sessionId}/skill",
    parameters: [pathParam("sessionId")],
    requestBody: { schema: "SessionSkillRequest", required: true },
    responses: {
      "200": jsonResponse("SessionSkillResponse"),
      "202": jsonResponse("SessionSkillResponse", "Accepted"),
    },
  },
  {
    operationId: "listForms",
    method: "get",
    path: "/api/mastra/matrix/sessions/{sessionId}/forms",
    parameters: [pathParam("sessionId")],
    responses: { "200": jsonResponse("FormsResponse") },
  },
  {
    operationId: "replyForm",
    method: "post",
    path: "/api/mastra/matrix/sessions/{sessionId}/forms/{formId}/reply",
    parameters: [pathParam("sessionId"), pathParam("formId")],
    requestBody: { schema: "FormReplyRequest", required: true },
    responses: { "200": emptyResponse() },
  },
  {
    operationId: "cancelForm",
    method: "post",
    path: "/api/mastra/matrix/sessions/{sessionId}/forms/{formId}/cancel",
    parameters: [pathParam("sessionId"), pathParam("formId")],
    requestBody: { schema: "CancelFormRequest", required: false },
    responses: { "200": emptyResponse() },
  },
  {
    operationId: "listWorkspaces",
    method: "get",
    path: "/api/mastra/matrix/workspaces",
    parameters: [queryParam("dir")],
    responses: { "200": jsonResponse("WorkspaceListResponse") },
  },
  {
    operationId: "listPendingApprovals",
    method: "get",
    path: "/api/mastra/matrix/approvals/pending",
    responses: { "200": jsonResponse("PendingApprovalsResponse") },
  },
  {
    operationId: "submitApproval",
    method: "post",
    path: "/api/mastra/matrix/approvals/{approvalId}/decision",
    parameters: [pathParam("approvalId")],
    requestBody: { schema: "ApprovalDecisionRequest", required: true },
    responses: { "200": jsonResponse("ApprovalDecisionResponse") },
  },

  // ---- Platform: MCP catalog, OpenCode capabilities/fs, push ----
  {
    operationId: "listMCPTools",
    method: "get",
    path: "/api/mastra/matrix/mcp/tools",
    responses: { "200": jsonResponse("MCPToolsResponse") },
  },
  {
    operationId: "listOpenCodeMCP",
    method: "get",
    path: "/api/mastra/matrix/opencode/mcp",
    parameters: [queryParam("workspace")],
    responses: { "200": jsonResponse("OpenCodeMCPServersResponse") },
  },
  {
    operationId: "listProjectCommands",
    method: "get",
    path: "/api/mastra/matrix/capabilities/commands",
    parameters: [queryParam("workspace")],
    responses: { "200": jsonResponse("CommandsResponse") },
  },
  {
    operationId: "listProjectSkills",
    method: "get",
    path: "/api/mastra/matrix/capabilities/skills",
    parameters: [queryParam("workspace")],
    responses: { "200": jsonResponse("ProjectSkillsResponse") },
  },
  {
    operationId: "listChatWorkspaceSkills",
    method: "get",
    path: "/api/mastra/matrix/chat/workspace/skills",
    responses: { "200": jsonResponse("ChatWorkspaceSkillsResponse") },
  },
  {
    operationId: "readProjectSkillFile",
    method: "get",
    path: "/api/mastra/matrix/capabilities/skills/{skillId}/file",
    parameters: [
      pathParam("skillId"),
      queryParam("path", str(), true),
      queryParam("workspace"),
    ],
    responses: { "200": jsonResponse("OpenCodeFileReadResult") },
  },
  {
    operationId: "listProjectReferences",
    method: "get",
    path: "/api/mastra/matrix/capabilities/references",
    parameters: [queryParam("workspace")],
    responses: { "200": jsonResponse("ReferencesResponse") },
  },
  {
    operationId: "findProjectFiles",
    method: "get",
    path: "/api/mastra/matrix/capabilities/fs/find",
    parameters: [
      queryParam("query", str(), true),
      queryParam("type"),
      queryParam("limit", int()),
      queryParam("workspace"),
    ],
    responses: { "200": jsonResponse("FsEntriesResponse") },
  },
  {
    operationId: "listProjectFiles",
    method: "get",
    path: "/api/mastra/matrix/capabilities/fs/list",
    parameters: [queryParam("path"), queryParam("workspace")],
    responses: { "200": jsonResponse("FsEntriesResponse") },
  },
  {
    operationId: "readOpenCodeFile",
    method: "get",
    path: "/api/mastra/matrix/opencode/fs/read",
    parameters: [queryParam("path", str(), true), queryParam("workspace")],
    responses: { "200": jsonResponse("OpenCodeFileReadResult") },
  },
  {
    operationId: "writeOpenCodeFile",
    method: "post",
    path: "/api/mastra/matrix/opencode/fs/write",
    requestBody: { schema: "OpenCodeFsWriteRequest", required: true },
    responses: { "200": jsonResponse("OpenCodeFsWriteResult") },
  },
  {
    operationId: "registerPushTokens",
    method: "post",
    path: "/api/mastra/matrix/push/device-token",
    requestBody: { schema: "PushDeviceTokenRequest", required: true },
    responses: { "200": emptyResponse() },
  },

  // ---- Mastra native memory ----
  {
    operationId: "getWorkingMemory",
    method: "get",
    path: "/api/mastra/memory/threads/{threadId}/working-memory",
    parameters: [
      pathParam("threadId"),
      queryParam("agentId", str(), true),
      queryParam("resourceId", str(), true),
    ],
    responses: { "200": jsonResponse("WorkingMemoryResponse") },
  },
  {
    operationId: "updateWorkingMemory",
    method: "post",
    path: "/api/mastra/memory/threads/{threadId}/working-memory",
    parameters: [
      pathParam("threadId"),
      queryParam("agentId", str(), true),
      queryParam("resourceId", str(), true),
    ],
    requestBody: { schema: "UpdateWorkingMemoryRequest", required: true },
    responses: { "200": emptyResponse() },
  },
  {
    operationId: "searchMemories",
    method: "get",
    path: "/api/mastra/memory/search",
    parameters: [
      queryParam("agentId", str(), true),
      queryParam("searchQuery", str(), true),
      queryParam("resourceId", str(), true),
      queryParam("limit", int()),
    ],
    responses: { "200": jsonResponse("SearchMemoryResponse") },
  },

  // ---- Mastra native workflows ----
  {
    operationId: "listWorkflows",
    method: "get",
    path: "/api/mastra/workflows",
    responses: { "200": jsonResponse("WorkflowCatalog") },
  },
  {
    operationId: "createWorkflowRun",
    method: "post",
    path: "/api/mastra/workflows/{id}/create-run",
    parameters: [pathParam("id")],
    requestBody: { schema: "CreateWorkflowRunRequest", required: true },
    responses: { "200": jsonResponse("CreateWorkflowRunResponse") },
  },
  {
    operationId: "startWorkflow",
    method: "post",
    path: "/api/mastra/workflows/{id}/start",
    parameters: [pathParam("id"), queryParam("runId", str(), true)],
    requestBody: { schema: "WorkflowStartRequest", required: true },
    responses: {
      "200": emptyResponse(),
      "202": emptyResponse("Accepted"),
    },
  },
  {
    operationId: "resumeWorkflow",
    method: "post",
    path: "/api/mastra/workflows/{id}/resume",
    parameters: [pathParam("id"), queryParam("runId", str(), true)],
    requestBody: { schema: "WorkflowResumeRequest", required: true },
    responses: {
      "200": emptyResponse(),
      "202": emptyResponse("Accepted"),
    },
  },
  {
    operationId: "getWorkflowRun",
    method: "get",
    path: "/api/mastra/workflows/{id}/runs/{runId}",
    parameters: [pathParam("id"), pathParam("runId")],
    responses: { "200": jsonResponse("WorkflowRunResponse") },
  },

  // ---- Matrix RAG / network / evals / telemetry / logs ----
  {
    operationId: "listRagDocuments",
    method: "get",
    path: "/api/mastra/matrix/rag/documents",
    parameters: [queryParam("limit", int())],
    responses: { "200": jsonResponse("RagDocumentsResponse") },
  },
  {
    operationId: "ingestRag",
    method: "post",
    path: "/api/mastra/matrix/rag/ingest",
    requestBody: { schema: "RagIngestRequest", required: true },
    responses: { "200": jsonResponse("RagIngestResponse") },
  },
  {
    operationId: "queryRag",
    method: "post",
    path: "/api/mastra/matrix/rag/query",
    requestBody: { schema: "RagQueryRequest", required: true },
    responses: { "200": jsonResponse("RagQueryResponse") },
  },
  {
    operationId: "deleteRagDocument",
    method: "delete",
    path: "/api/mastra/matrix/rag/documents/{id}",
    parameters: [pathParam("id")],
    responses: { "200": emptyResponse() },
  },
  {
    operationId: "listNetworkAgents",
    method: "get",
    path: "/api/mastra/matrix/network/agents",
    responses: { "200": jsonResponse("NetworkAgentsResponse") },
  },
  {
    operationId: "runNetworkTask",
    method: "post",
    path: "/api/mastra/matrix/network/run",
    requestBody: { schema: "NetworkRunRequest", required: true },
    responses: { "200": jsonResponse("AgentNetworkRunResult") },
  },
  {
    operationId: "getEvalsSummary",
    method: "get",
    path: "/api/mastra/matrix/evals",
    parameters: [queryParam("limit", int())],
    responses: { "200": jsonResponse("EvalSummary") },
  },
  {
    operationId: "getTelemetryTraces",
    method: "get",
    path: "/api/mastra/observability/traces",
    parameters: [queryParam("perPage", int())],
    responses: { "200": jsonResponse("ObservabilityTracesResponse") },
  },
  {
    operationId: "getObservabilitySummary",
    method: "get",
    path: "/api/mastra/matrix/observability/summary",
    responses: { "200": jsonResponse("ObservabilitySummaryResponse") },
  },
  {
    operationId: "getLogsCatalog",
    method: "get",
    path: "/api/mastra/matrix/logs",
    responses: { "200": jsonResponse("LogsCatalog") },
  },
  {
    operationId: "getLogTail",
    method: "get",
    path: "/api/mastra/matrix/logs/tail",
    parameters: [queryParam("stream", str(), true), queryParam("lines", int())],
    responses: { "200": jsonResponse("LogTailResponse") },
  },
];

function rewriteRefs(value: any): any {
  if (Array.isArray(value)) return value.map(rewriteRefs);
  if (value && typeof value === "object") {
    const out: Record<string, any> = {};
    for (const [key, raw] of Object.entries(value)) {
      if (key === "$ref" && typeof raw === "string") {
        const match = raw.match(/^(?:[a-z-]+\.schema\.json)?#\/\$defs\/(.+)$/);
        out[key] = match ? `#/components/schemas/${match[1]}` : raw;
      } else {
        out[key] = rewriteRefs(raw);
      }
    }
    return out;
  }
  return value;
}

function collectRefs(value: any, out: Set<string>): void {
  if (Array.isArray(value)) {
    for (const item of value) collectRefs(item, out);
    return;
  }
  if (value && typeof value === "object") {
    if (typeof value.$ref === "string") {
      const prefix = "#/components/schemas/";
      if (value.$ref.startsWith(prefix)) out.add(value.$ref.slice(prefix.length));
    }
    for (const [key, child] of Object.entries(value)) {
      if (key !== "$ref") collectRefs(child, out);
    }
  }
}

export function buildOpenAPIArtifacts(
  contractSchemas: Record<string, Schema>,
): OpenAPIArtifacts {
  const allSchemas: Record<string, Schema> = {
    ...rewriteRefs(contractSchemas),
    ...EXTRA_SCHEMAS,
  };

  const paths: Record<string, Record<string, any>> = {};
  for (const operation of operations) {
    const pathItem = (paths[operation.path] ??= {});
    const op: Record<string, any> = {
      operationId: operation.operationId,
      responses: operation.responses,
    };
    if (operation.parameters?.length) op.parameters = operation.parameters;
    if (operation.requestBody) {
      op.requestBody = {
        required: operation.requestBody.required ?? false,
        content: jsonContent(operation.requestBody.schema),
      };
    }
    if (pathItem[operation.method]) {
      throw new Error(
        `Duplicate OpenAPI operation for ${operation.method.toUpperCase()} ${operation.path}`,
      );
    }
    pathItem[operation.method] = op;
  }

  // Include every schema reachable from operations plus its transitive refs.
  const referenced = new Set<string>();
  collectRefs(paths, referenced);
  const queue = [...referenced];
  while (queue.length) {
    const name = queue.pop()!;
    const schema = allSchemas[name];
    if (!schema) throw new Error(`OpenAPI schema not found: ${name}`);
    const nested = new Set<string>();
    collectRefs(schema, nested);
    for (const dep of nested) {
      if (!referenced.has(dep)) {
        referenced.add(dep);
        queue.push(dep);
      }
    }
  }

  const componentSchemas: Record<string, Schema> = {};
  for (const name of [...referenced].sort()) {
    componentSchemas[name] = allSchemas[name]!;
  }

  const swiftTypeOverrides: Record<string, string> = {};
  for (const name of Object.keys(componentSchemas).sort()) {
    if (HANDWRITTEN_SWIFT_TYPES[name]) {
      swiftTypeOverrides[name] = HANDWRITTEN_SWIFT_TYPES[name];
    } else if (NESTED_SWIFT_TYPES[name]) {
      swiftTypeOverrides[name] = NESTED_SWIFT_TYPES[name];
    } else if (Object.prototype.hasOwnProperty.call(contractSchemas, name)) {
      swiftTypeOverrides[name] = name;
    }
  }

  const document = {
    openapi: "3.1.0",
    info: {
      title: "Matrix Agent API",
      version: "1.0.0",
      description:
        "Generated from contracts/schemas/*.json + contracts/codegen/openapi.ts for the Swift client.",
    },
    servers: [{ url: "/", description: "Matrix agent server" }],
    paths,
    components: { schemas: componentSchemas },
  };

  return { document, swiftTypeOverrides };
}
