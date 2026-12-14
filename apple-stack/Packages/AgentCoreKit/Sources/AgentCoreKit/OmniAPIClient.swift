import Foundation

public struct OmniServerConfiguration: Sendable, Equatable {
    public let baseURL: URL
    public let authToken: String?

    public init(baseURL: URL, authToken: String? = nil) {
        self.baseURL = baseURL
        self.authToken = authToken
    }

    /// Computed on purpose: the macOS app can launch before the agent
    /// server has generated its Keychain token on first run. A `static let`
    /// would freeze `authToken` as `nil` for the whole process lifetime;
    /// a computed property re-reads the Keychain every time a client is
    /// constructed or reconfigured.
    public static var localDefault: OmniServerConfiguration {
        OmniServerConfiguration(
            baseURL: URL(string: "http://127.0.0.1:3000")!,
            authToken: localAuthToken()
        )
    }

    /// The agent server persists its generated token in the macOS Keychain
    /// (`LocalAuthTokenStore`). Native apps read it directly so local auth
    /// does not require a manual token.
    private static func localAuthToken() -> String? {
        LocalAuthTokenStore.read()
    }
}

/// Carries the HTTP status code and a snippet of the server's error body so
/// callers can surface actionable diagnostics (and distinguish 401 from other
/// failures) instead of a generic "bad server response".
public struct OmniAPIError: LocalizedError, Sendable, Equatable {
    public let statusCode: Int
    /// Truncated UTF-8 body of the non-2xx response, when one was available.
    public let body: String?

    public init(statusCode: Int, body: String? = nil) {
        self.statusCode = statusCode
        self.body = body
    }

    public var errorDescription: String? {
        let base = "服务器错误 (HTTP \(statusCode))"
        guard let body, !body.isEmpty else { return base }
        return "\(base)：\(body)"
    }
}

public actor OmniAPIClient {
    public nonisolated let config: OmniServerConfiguration
    private let session: URLSession
    private let decoder: JSONDecoder
    private let encoder: JSONEncoder

    /// Fixed identifiers used by the server's Matrix memory engine for the
    /// resource-scoped working-memory anchor thread.
    private static let matrixAgentId = "matrixChat"
    private static let matrixResourceId = "matrix-chat"
    private static let workingMemoryThreadId = "matrix-working-memory-anchor"

    public init(config: OmniServerConfiguration, session: URLSession = .shared) {
        self.config = config
        self.session = session
        self.decoder = JSONDecoder()
        self.encoder = JSONEncoder()
    }

    public nonisolated func sseStream() -> OmniSSEStream {
        OmniSSEStream(config: config, session: session)
    }

    public func getHealth() async throws -> OmniHealthStatus {
        try await request("health")
    }

    public func listSessions(mode: InteractionMode? = nil) async throws -> [Session] {
        struct Response: Decodable { let sessions: [Session] }
        let queryItems = mode.map { [URLQueryItem(name: "mode", value: $0.rawValue)] }
        let response: Response = try await request(
            "api/mastra/matrix/sessions",
            queryItems: queryItems
        )
        return response.sessions
    }

    public func getSession(
        sessionId: String
    ) async throws -> (
        session: Session,
        messages: [Message],
        activeStream: ActiveStreamSnapshot?,
        queuedTurns: [QueuedTurnSnapshot]?
    ) {
        struct Response: Decodable {
            let session: Session
            let messages: [Message]
            let activeStream: ActiveStreamSnapshot?
            let queuedTurns: [QueuedTurnSnapshot]?
        }
        let decoded: Response = try await request("api/mastra/matrix/sessions/\(sessionId)")
        return (decoded.session, decoded.messages, decoded.activeStream, decoded.queuedTurns)
    }

    public func createSession(
        mode: InteractionMode,
        title: String? = nil,
        workspacePath: String? = nil,
        modelTier: ModelTier = .local
    ) async throws -> Session {
        struct Payload: Encodable {
            let mode: InteractionMode
            let title: String?
            let workspacePath: String?
            let modelTier: ModelTier
        }
        struct Response: Decodable { let session: Session }

        let response: Response = try await request(
            "api/mastra/matrix/sessions",
            body: Payload(mode: mode, title: title, workspacePath: workspacePath, modelTier: modelTier)
        )
        return response.session
    }

    public func renameSession(sessionId: String, title: String) async throws -> Session {
        struct Payload: Encodable { let title: String }
        struct Response: Decodable { let session: Session }

        let response: Response = try await request(
            "api/mastra/matrix/sessions/\(sessionId)",
            method: "PATCH",
            body: Payload(title: title)
        )
        return response.session
    }

    public func updateSessionWorkspace(sessionId: String, workspacePath: String) async throws -> Session {
        struct Payload: Encodable { let workspacePath: String }
        struct Response: Decodable { let session: Session }

        let response: Response = try await request(
            "api/mastra/matrix/sessions/\(sessionId)",
            method: "PATCH",
            body: Payload(workspacePath: workspacePath)
        )
        return response.session
    }

    public func deleteSession(sessionId: String) async throws {
        _ = try await send(
            path: "api/mastra/matrix/sessions/\(sessionId)",
            method: "DELETE"
        )
    }

    public func sendMessage(
        sessionId: String,
        turnMode: TurnMode = .chat,
        content: String,
        platform: ClientPlatform,
        modelTier: ModelTier? = nil,
        localModelId: String? = nil,
        context: PromptContext? = nil,
        attachments: [ChatAttachment]? = nil
    ) async throws -> String {
        struct Payload: Encodable {
            let turnMode: TurnMode
            let content: String
            let platform: ClientPlatform
            let modelTier: ModelTier?
            let localModelId: String?
            let context: PromptContext?
            let attachments: [ChatAttachment]?
        }
        struct Response: Decodable {
            let accepted: Bool
            let messageId: String
        }

        let response: Response = try await request(
            "api/mastra/matrix/sessions/\(sessionId)/messages",
            body: Payload(
                turnMode: turnMode,
                content: content,
                platform: platform,
                modelTier: modelTier,
                localModelId: localModelId,
                context: context,
                attachments: attachments
            )
        )
        return response.messageId
    }

    public func abortSession(sessionId: String) async throws {
        try await sendEmpty("api/mastra/matrix/sessions/\(sessionId)/abort")
    }

    public func truncateSession(sessionId: String, deleteCount: Int) async throws {
        struct Payload: Encodable { let deleteCount: Int }
        try await sendJSON(
            "api/mastra/matrix/sessions/\(sessionId)/truncate",
            body: Payload(deleteCount: deleteCount)
        )
    }

    public func listWorkspaces(dir: String? = nil) async throws -> WorkspaceListResponse {
        let queryItems = dir.flatMap { $0.isEmpty ? nil : [URLQueryItem(name: "dir", value: $0)] }
        return try await request("api/mastra/matrix/workspaces", queryItems: queryItems)
    }

    public func listPendingApprovals() async throws -> [ApprovalRequest] {
        struct Response: Decodable { let approvals: [ApprovalRequest] }
        let response: Response = try await request("api/mastra/matrix/approvals/pending")
        return response.approvals
    }

    public func submitApproval(
        approvalId: String,
        decision: ApprovalDecision,
        platform: ClientPlatform,
        reason: String? = nil
    ) async throws -> ApprovalRequest {
        struct Payload: Encodable {
            let decision: ApprovalDecision
            let platform: ClientPlatform
            let reason: String?
        }
        struct Response: Decodable { let approval: ApprovalRequest }

        let response: Response = try await request(
            "api/mastra/matrix/approvals/\(approvalId)/decision",
            body: Payload(decision: decision, platform: platform, reason: reason)
        )
        return response.approval
    }

    // MARK: - MCP Catalog (Matrix Chat registry + OpenCode servers)

    /// Matrix Chat MCP registry tools (Chat mode's tool source). Mirrors
    /// client-sdk `listMCPTools`.
    public func listMCPTools() async throws -> [MCPToolSummary] {
        struct Response: Decodable { let tools: [MCPToolSummary] }
        let response: Response = try await request("api/mastra/matrix/mcp/tools")
        return response.tools
    }

    /// OpenCode-native MCP servers (Code mode's tool source), scoped to the
    /// given workspace when provided. Mirrors client-sdk `listOpenCodeMCP`.
    public func listOpenCodeMCP(workspacePath: String? = nil) async throws -> [OpenCodeMCPServer] {
        struct Response: Decodable { let servers: [OpenCodeMCPServer] }
        let queryItems = workspacePath.flatMap { $0.isEmpty ? nil : [URLQueryItem(name: "workspace", value: $0)] }
        let response: Response = try await request(
            "api/mastra/matrix/opencode/mcp",
            queryItems: queryItems
        )
        return response.servers
    }

    public func listProjectCommands(workspacePath: String? = nil) async throws -> [OpenCodeCommandInfo] {
        guard let workspacePath, !workspacePath.isEmpty else { return [] }
        struct Response: Decodable { let commands: [OpenCodeCommandInfo] }
        let queryItems = [URLQueryItem(name: "workspace", value: workspacePath)]
        let response: Response = try await request(
            "api/mastra/matrix/capabilities/commands",
            queryItems: queryItems
        )
        return response.commands
    }

    public func listProjectSkills(workspacePath: String? = nil) async throws -> [OpenCodeSkillInfo] {
        guard let workspacePath, !workspacePath.isEmpty else { return [] }
        struct Response: Decodable { let skills: [OpenCodeSkillInfo] }
        let queryItems = [URLQueryItem(name: "workspace", value: workspacePath)]
        let response: Response = try await request(
            "api/mastra/matrix/capabilities/skills",
            queryItems: queryItems
        )
        return response.skills
    }

    public func listChatWorkspaceSkills() async throws -> [ChatWorkspaceSkillSummary] {
        struct Response: Decodable { let skills: [ChatWorkspaceSkillSummary] }
        let response: Response = try await request("api/mastra/matrix/chat/workspace/skills")
        return response.skills
    }

    public func readProjectSkillFile(
        skillId: String,
        path: String,
        workspacePath: String? = nil
    ) async throws -> OpenCodeFileReadResult {
        var queryItems = [URLQueryItem(name: "path", value: path)]
        if let workspacePath, !workspacePath.isEmpty {
            queryItems.append(URLQueryItem(name: "workspace", value: workspacePath))
        }
        let encodedId = skillId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? skillId
        return try await request(
            "api/mastra/matrix/capabilities/skills/\(encodedId)/file",
            queryItems: queryItems
        )
    }

    public func listProjectReferences(workspacePath: String? = nil) async throws -> [OpenCodeReferenceInfo] {
        guard let workspacePath, !workspacePath.isEmpty else { return [] }
        struct Response: Decodable { let references: [OpenCodeReferenceInfo] }
        let queryItems = [URLQueryItem(name: "workspace", value: workspacePath)]
        let response: Response = try await request(
            "api/mastra/matrix/capabilities/references",
            queryItems: queryItems
        )
        return response.references
    }

    public func findProjectFiles(
        query: String,
        type: String? = nil,
        limit: Int? = nil,
        workspacePath: String? = nil
    ) async throws -> [OpenCodeFsEntry] {
        guard let workspacePath, !workspacePath.isEmpty else { return [] }
        struct Response: Decodable { let entries: [OpenCodeFsEntry] }
        var queryItems = [URLQueryItem(name: "query", value: query)]
        if let type, !type.isEmpty {
            queryItems.append(URLQueryItem(name: "type", value: type))
        }
        if let limit {
            queryItems.append(URLQueryItem(name: "limit", value: String(limit)))
        }
        queryItems.append(URLQueryItem(name: "workspace", value: workspacePath))
        let response: Response = try await request(
            "api/mastra/matrix/capabilities/fs/find",
            queryItems: queryItems
        )
        return response.entries
    }

    public func listProjectFiles(
        path: String? = nil,
        workspacePath: String? = nil
    ) async throws -> [OpenCodeFsEntry] {
        guard let workspacePath, !workspacePath.isEmpty else { return [] }
        struct Response: Decodable { let entries: [OpenCodeFsEntry] }
        var queryItems: [URLQueryItem] = []
        if let path, !path.isEmpty {
            queryItems.append(URLQueryItem(name: "path", value: path))
        }
        queryItems.append(URLQueryItem(name: "workspace", value: workspacePath))
        let response: Response = try await request(
            "api/mastra/matrix/capabilities/fs/list",
            queryItems: queryItems.isEmpty ? nil : queryItems
        )
        return response.entries
    }

    public func readOpenCodeFile(
        path: String,
        workspacePath: String? = nil
    ) async throws -> OpenCodeFileReadResult {
        var queryItems = [URLQueryItem(name: "path", value: path)]
        if let workspacePath, !workspacePath.isEmpty {
            queryItems.append(URLQueryItem(name: "workspace", value: workspacePath))
        }
        return try await request(
            "api/mastra/matrix/opencode/fs/read",
            queryItems: queryItems
        )
    }

    public func writeOpenCodeFile(
        path: String,
        content: String,
        encoding: String = "utf8",
        workspacePath: String? = nil
    ) async throws -> OpenCodeFsWriteResult {
        struct Payload: Encodable {
            let workspace: String?
            let path: String
            let content: String
            let encoding: String
        }
        return try await request(
            "api/mastra/matrix/opencode/fs/write",
            body: Payload(workspace: workspacePath, path: path, content: content, encoding: encoding)
        )
    }

    public func runSessionCommand(
        sessionId: String,
        name: String,
        text: String = "",
        platform: ClientPlatform = .macos,
        modelTier: ModelTier? = nil,
        localModelId: String? = nil
    ) async throws -> SessionCommandResponse {
        struct Payload: Encodable {
            let name: String
            let text: String
            let platform: ClientPlatform
            let modelTier: ModelTier?
            let localModelId: String?
        }
        let encodedId = sessionId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? sessionId
        return try await request(
            "api/mastra/matrix/sessions/\(encodedId)/command",
            body: Payload(
                name: name,
                text: text,
                platform: platform,
                modelTier: modelTier,
                localModelId: localModelId
            )
        )
    }

    public func activateSessionSkill(
        sessionId: String,
        id: String,
        resume: Bool = false,
        platform: ClientPlatform = .macos,
        modelTier: ModelTier? = nil,
        localModelId: String? = nil
    ) async throws -> SessionSkillResponse {
        struct Payload: Encodable {
            let id: String
            let resume: Bool
            let platform: ClientPlatform
            let modelTier: ModelTier?
            let localModelId: String?
        }
        let encodedId = sessionId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? sessionId
        return try await request(
            "api/mastra/matrix/sessions/\(encodedId)/skill",
            body: Payload(
                id: id,
                resume: resume,
                platform: platform,
                modelTier: modelTier,
                localModelId: localModelId
            )
        )
    }

    // MARK: - APNs Push Registration

    /// Registers / refreshes this device's APNs tokens with the agent server so
    /// approval events can be delivered while the iOS app is suspended (SSE is
    /// only alive in the foreground). `deviceToken` is the plain APNs token
    /// (hex-encoded here); `liveActivityToken` (optional) enables Dynamic
    /// Island / Lock Screen live-activity updates over push. Matches the
    /// generated `PushDeviceTokenRequest` contract (`push.schema.json`).
    public func registerPushTokens(
        deviceToken: Data,
        liveActivityToken: Data? = nil,
        platform: ClientPlatform = .ios
    ) async throws {
        struct Payload: Encodable {
            let platform: ClientPlatform
            let deviceToken: String
            let liveActivityToken: String?
        }
        try await sendJSON(
            "api/mastra/matrix/push/device-token",
            body: Payload(
                platform: platform,
                deviceToken: deviceToken.map { String(format: "%02x", $0) }.joined(),
                liveActivityToken: liveActivityToken.map { $0.map { String(format: "%02x", $0) }.joined() }
            )
        )
    }

    // MARK: - OpenCode Question Forms

    public func listForms(sessionId: String) async throws -> [FormRequest] {
        struct Response: Decodable { let forms: [FormRequest] }
        let response: Response = try await request(
            "api/mastra/matrix/sessions/\(sessionId)/forms"
        )
        return response.forms
    }

    public func replyForm(
        sessionId: String,
        formId: String,
        answer: [String: FormAnswerValue]
    ) async throws {
        struct Payload: Encodable { let answer: [String: FormAnswerValue] }
        try await sendJSON(
            "api/mastra/matrix/sessions/\(sessionId)/forms/\(formId)/reply",
            body: Payload(answer: answer)
        )
    }

    public func cancelForm(sessionId: String, formId: String) async throws {
        try await sendEmpty(
            "api/mastra/matrix/sessions/\(sessionId)/forms/\(formId)/cancel"
        )
    }

    // MARK: - Mastra Memory (Working Memory + pgvector Semantic Recall)

    // Working memory + semantic recall are served natively at
    // `/api/mastra/memory/*`; the working-memory anchor thread and resource id
    // are fixed by the server's Matrix memory engine.

    public func getWorkingMemory() async throws -> String {
        struct Response: Decodable { let workingMemory: String? }
        let response: Response = try await request(
            "api/mastra/memory/threads/\(Self.workingMemoryThreadId)/working-memory",
            queryItems: [
                URLQueryItem(name: "agentId", value: Self.matrixAgentId),
                URLQueryItem(name: "resourceId", value: Self.matrixResourceId),
            ]
        )
        return response.workingMemory ?? ""
    }

    public func updateWorkingMemory(_ content: String) async throws {
        struct Payload: Encodable { let workingMemory: String; let resourceId: String }
        try await sendJSON(
            "api/mastra/memory/threads/\(Self.workingMemoryThreadId)/working-memory",
            queryItems: [
                URLQueryItem(name: "agentId", value: Self.matrixAgentId),
                URLQueryItem(name: "resourceId", value: Self.matrixResourceId),
            ],
            body: Payload(workingMemory: content, resourceId: Self.matrixResourceId)
        )
    }

    public func searchMemories(query: String, limit: Int = 8) async throws -> [MemorySearchHit] {
        struct Response: Decodable { let results: [MemorySearchHit]? }
        let response: Response = try await request(
            "api/mastra/memory/search",
            queryItems: [
                URLQueryItem(name: "agentId", value: Self.matrixAgentId),
                URLQueryItem(name: "searchQuery", value: query),
                URLQueryItem(name: "resourceId", value: Self.matrixResourceId),
                URLQueryItem(name: "limit", value: String(limit)),
            ]
        )
        return response.results ?? []
    }

    // MARK: - Mastra vNext Workflows (with suspend/resume)

    // Workflow orchestration is served natively at `/api/mastra/workflows/*`:
    // create-run → start/resume (fire-and-forget) → poll the run result.

    /// Native `GET /workflows` returns a record keyed by workflow id; map it to
    /// the Matrix `WorkflowSummary` shape.
    public func listWorkflows() async throws -> [WorkflowSummary] {
        struct Info: Decodable { let name: String?; let description: String? }
        let record: [String: Info] = try await request("api/mastra/workflows")
        return record.map { id, info in
            WorkflowSummary(
                id: id,
                name: info.name ?? id,
                description: info.description ?? "",
                supportsSuspendResume: true
            )
        }
    }

    public func runWorkflow(
        id: String,
        modelTier: ModelTier,
        workspacePath: String? = nil
    ) async throws -> WorkflowRunResult {
        struct CreateRunResponse: Decodable { let runId: String }
        struct InputData: Encodable { let modelTier: ModelTier; let workspacePath: String? }
        struct StartPayload: Encodable { let inputData: InputData }

        // 1. Create a run to obtain its id.
        let createResponse: CreateRunResponse = try await request(
            "api/mastra/workflows/\(id)/create-run",
            body: [String: String]()
        )
        let runId = createResponse.runId

        // 2. Start the run (native `start` is fire-and-forget).
        try await sendJSON(
            "api/mastra/workflows/\(id)/start",
            queryItems: [URLQueryItem(name: "runId", value: runId)],
            body: StartPayload(
                inputData: InputData(modelTier: modelTier, workspacePath: workspacePath)
            )
        )

        // 3. Poll until the run reaches a terminal/suspended state.
        return try await pollWorkflowRun(id: id, runId: runId)
    }

    public func resumeWorkflow(
        id: String,
        runId: String,
        stepId: String,
        approved: Bool,
        customTitle: String? = nil
    ) async throws -> WorkflowRunResult {
        struct ResumeData: Encodable {
            let approved: Bool
            let customTitle: String?
        }
        struct Payload: Encodable {
            let step: String
            let resumeData: ResumeData
        }
        try await sendJSON(
            "api/mastra/workflows/\(id)/resume",
            queryItems: [URLQueryItem(name: "runId", value: runId)],
            body: Payload(
                step: stepId,
                resumeData: ResumeData(approved: approved, customTitle: customTitle)
            )
        )
        return try await pollWorkflowRun(id: id, runId: runId)
    }

    /// Polls `GET /workflows/:id/runs/:runId` until the run leaves the running
    /// state, then maps the native run record onto `WorkflowRunResult`.
    private func pollWorkflowRun(
        id: String,
        runId: String,
        attempts: Int = 120,
        intervalNanos: UInt64 = 500_000_000
    ) async throws -> WorkflowRunResult {
        struct NativeRun: Decodable {
            let runId: String?
            let status: String?
            let result: WorkflowRunOutput?
            let payload: WorkflowSuspendPayload?
            let error: String?
        }
        var last: NativeRun?
        for attempt in 0..<attempts {
            let run: NativeRun = try await request(
                "api/mastra/workflows/\(id)/runs/\(runId)"
            )
            last = run
            let status = run.status ?? ""
            let terminal = ["success", "failed", "canceled", "cancelled",
                            "suspended", "paused", "waiting", "pending"]
            if terminal.contains(status) && status != "pending" && status != "waiting" {
                return WorkflowRunResult(
                    runId: run.runId ?? runId,
                    workflowId: id,
                    status: status,
                    suspendPayload: run.payload,
                    result: run.result,
                    error: run.error
                )
            }
            if attempt < attempts - 1 {
                try await Task.sleep(nanoseconds: intervalNanos)
            }
        }
        return WorkflowRunResult(
            runId: last?.runId ?? runId,
            workflowId: id,
            status: last?.status ?? "running",
            suspendPayload: last?.payload,
            result: last?.result,
            error: last?.error
        )
    }

    // MARK: - Mastra RAG Knowledge Base

    public func listRagDocuments(limit: Int = 100) async throws -> (stats: RagStats, documents: [RagDocumentSummary]) {
        struct Response: Decodable {
            let stats: RagStats
            let documents: [RagDocumentSummary]
        }
        let decoded: Response = try await request(
            "api/mastra/matrix/rag/documents",
            queryItems: [URLQueryItem(name: "limit", value: String(limit))]
        )
        return (decoded.stats, decoded.documents)
    }

    public func ingestRagPath(path: String, recursive: Bool = true, maxFiles: Int = 60) async throws -> RagIngestPathResult {
        struct Payload: Encodable {
            let path: String
            let recursive: Bool
            let maxFiles: Int
        }
        return try await request(
            "api/mastra/matrix/rag/ingest",
            body: Payload(path: path, recursive: recursive, maxFiles: maxFiles)
        )
    }

    public func ingestRagText(title: String, content: String, docType: String = "markdown") async throws -> RagIngestTextResult {
        struct Payload: Encodable {
            let title: String
            let content: String
            let docType: String
        }
        return try await request(
            "api/mastra/matrix/rag/ingest",
            body: Payload(title: title, content: content, docType: docType)
        )
    }

    public func queryRag(query: String, topK: Int = 5) async throws -> [RagSearchHit] {
        struct Payload: Encodable {
            let query: String
            let topK: Int
        }
        struct Response: Decodable {
            let results: [RagSearchHit]
        }
        let response: Response = try await request(
            "api/mastra/matrix/rag/query",
            body: Payload(query: query, topK: topK)
        )
        return response.results
    }

    public func deleteRagDocument(id: String) async throws {
        // Document ids may contain `/` or `%` (e.g. path-like ids). Build the
        // URL through `percentEncodedPath` so the id is encoded exactly once:
        // `appendingPathComponent` would re-encode `%` (double encoding) and
        // split `/` into path segments, making the delete 404 every time.
        guard var components = URLComponents(
            url: config.baseURL,
            resolvingAgainstBaseURL: false
        ) else {
            throw URLError(.badURL)
        }
        let pathAllowedExcludingSlash = CharacterSet.urlPathAllowed.subtracting(
            CharacterSet(charactersIn: "/")
        )
        let encoded = id.addingPercentEncoding(withAllowedCharacters: pathAllowedExcludingSlash) ?? id
        let basePath = components.percentEncodedPath.hasSuffix("/")
            ? String(components.percentEncodedPath.dropLast())
            : components.percentEncodedPath
        components.percentEncodedPath = "\(basePath)/api/mastra/matrix/rag/documents/\(encoded)"
        guard let url = components.url else {
            throw URLError(.badURL)
        }
        var request = URLRequest(url: url)
        request.httpMethod = "DELETE"
        applyAuth(&request)
        let (data, response) = try await session.data(for: request)
        try validateHTTP(response, data: data)
    }

    // MARK: - Mastra Agent Network, Evals & OTel Telemetry

    public func listNetworkAgents() async throws -> [SpecialistAgentInfo] {
        struct Response: Decodable { let agents: [SpecialistAgentInfo] }
        let response: Response = try await request("api/mastra/matrix/network/agents")
        return response.agents
    }

    public func runNetworkTask(task: String, modelTier: ModelTier) async throws -> AgentNetworkRunResult {
        struct Payload: Encodable {
            let task: String
            let modelTier: ModelTier
        }
        return try await request(
            "api/mastra/matrix/network/run",
            body: Payload(task: task, modelTier: modelTier)
        )
    }

    public func getEvalsSummary(limit: Int = 20) async throws -> EvalSummary {
        return try await request(
            "api/mastra/matrix/evals",
            queryItems: [URLQueryItem(name: "limit", value: String(limit))]
        )
    }

    /// Native observability traces (`GET /api/mastra/observability/traces`) plus
    /// the server's real observability configuration. Spans and the summary are
    /// decoded in their native Mastra shapes; nothing is synthesized client-side.
    public func getTelemetryTraces(limit: Int = 30) async throws -> (summary: TelemetrySummary, spans: [TelemetrySpanRecord]) {
        struct NativeResponse: Decodable { let spans: [TelemetrySpanRecord]? }
        struct ConfigResponse: Decodable {
            let serviceName: String?
            let otelEnabled: Bool?
            let otlpEndpoint: String?
        }

        async let tracesRequest: NativeResponse = request(
            "api/mastra/observability/traces",
            queryItems: [URLQueryItem(name: "perPage", value: String(limit))]
        )
        async let configRequest: ConfigResponse = request(
            "api/mastra/matrix/observability/summary"
        )

        let response = try await tracesRequest
        let config = try await configRequest
        let spans = response.spans ?? []
        let errorCount = spans.filter { $0.status == "error" }.count
        let avgDurationMs = spans.isEmpty
            ? 0
            : Int(spans.map(\.durationMs).reduce(0, +) / Double(spans.count))

        var byOperation: [String: JSONValue] = [:]
        for (spanType, group) in Dictionary(grouping: spans, by: \.spanType) {
            let groupErrors = group.filter { $0.status == "error" }.count
            let groupAvg = group.isEmpty
                ? 0
                : Int(group.map(\.durationMs).reduce(0, +) / Double(group.count))
            byOperation[spanType] = .object([
                "count": .number(Double(group.count)),
                "avgDurationMs": .number(Double(groupAvg)),
                "errorCount": .number(Double(groupErrors)),
            ])
        }

        let summary = TelemetrySummary(
            serviceName: config.serviceName ?? "matrix-agent",
            otelEnabled: config.otelEnabled ?? false,
            otlpEndpoint: config.otlpEndpoint,
            totalSpans: spans.count,
            errorCount: errorCount,
            avgDurationMs: avgDurationMs,
            byOperation: byOperation
        )
        return (summary, spans)
    }

    // MARK: - Agent-server Log Streams (~/Library/Logs/matrix-agent)

    /// Catalog of agent-server log files (manual-start combined log plus the
    /// launchd stdout/stderr pair). Mirrors client-sdk `getLogsCatalog`.
    public func getLogsCatalog() async throws -> LogsCatalog {
        try await request("api/mastra/matrix/logs")
    }

    /// Tail of one agent-server log stream. The server caps the window
    /// (at most 5000 lines, at least 50). Mirrors client-sdk `getLogTail`.
    public func getLogTail(stream: String, lines: Int = 500) async throws -> LogTailResponse {
        return try await request(
            "api/mastra/matrix/logs/tail",
            queryItems: [
                URLQueryItem(name: "stream", value: stream),
                URLQueryItem(name: "lines", value: String(lines)),
            ]
        )
    }

    // MARK: - Generic request plumbing

    /// Builds, authorizes, sends and validates an HTTP request, returning the
    /// raw response body. Every endpoint method funnels through this helper so
    /// URL construction, bearer auth and error mapping cannot drift.
    private func send(
        path: String,
        method: String = "GET",
        queryItems: [URLQueryItem]? = nil,
        body: Data? = nil
    ) async throws -> Data {
        let url = try makeURL(path: path, queryItems: queryItems)
        var request = URLRequest(url: url)
        request.httpMethod = method
        if let body {
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = body
        }
        applyAuth(&request)
        let (data, response) = try await session.data(for: request)
        try validateHTTP(response, data: data)
        return data
    }

    private func request<T: Decodable>(
        _ path: String,
        method: String = "GET",
        queryItems: [URLQueryItem]? = nil
    ) async throws -> T {
        let data = try await send(path: path, method: method, queryItems: queryItems)
        return try decoder.decode(T.self, from: data)
    }

    private func request<T: Decodable, Body: Encodable>(
        _ path: String,
        method: String = "POST",
        queryItems: [URLQueryItem]? = nil,
        body: Body
    ) async throws -> T {
        let data = try await send(
            path: path,
            method: method,
            queryItems: queryItems,
            body: try encoder.encode(body)
        )
        return try decoder.decode(T.self, from: data)
    }

    private func sendJSON<Body: Encodable>(
        _ path: String,
        method: String = "POST",
        queryItems: [URLQueryItem]? = nil,
        body: Body
    ) async throws {
        _ = try await send(
            path: path,
            method: method,
            queryItems: queryItems,
            body: try encoder.encode(body)
        )
    }

    private func sendEmpty(
        _ path: String,
        method: String = "POST",
        queryItems: [URLQueryItem]? = nil
    ) async throws {
        _ = try await send(
            path: path,
            method: method,
            queryItems: queryItems,
            body: Data("{}".utf8)
        )
    }

    private func makeURL(path: String, queryItems: [URLQueryItem]? = nil) throws -> URL {
        let base = config.baseURL.appendingPathComponent(path)
        guard var components = URLComponents(url: base, resolvingAgainstBaseURL: false) else {
            throw URLError(.badURL)
        }
        if let queryItems, !queryItems.isEmpty {
            components.queryItems = queryItems
        }
        guard let url = components.url else {
            throw URLError(.badURL)
        }
        return url
    }

    private func applyAuth(_ request: inout URLRequest) {
        if let token = config.authToken, !token.isEmpty {
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }
    }

    /// Throws `OmniAPIError` carrying the status code and (when available) the
    /// response body snippet for non-2xx responses, so callers can show the
    /// server's own error details instead of a generic connection error.
    private func validateHTTP(_ response: URLResponse, data: Data? = nil) throws {
        guard let http = response as? HTTPURLResponse else {
            throw URLError(.badServerResponse)
        }
        guard (200..<300).contains(http.statusCode) else {
            var body: String?
            if let data, !data.isEmpty, let text = String(data: data, encoding: .utf8) {
                body = String(text.prefix(512))
            }
            throw OmniAPIError(statusCode: http.statusCode, body: body)
        }
    }
}
