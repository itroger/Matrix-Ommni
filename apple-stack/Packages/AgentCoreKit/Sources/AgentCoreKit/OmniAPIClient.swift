import Foundation

public struct OmniServerConfiguration: Sendable, Equatable {
    public let baseURL: URL
    public let authToken: String?

    public init(baseURL: URL, authToken: String? = nil) {
        self.baseURL = baseURL
        self.authToken = authToken
    }

    public static let localDefault = OmniServerConfiguration(
        baseURL: URL(string: "http://127.0.0.1:3000")!,
        authToken: localAuthToken()
    )

    /// The agent server generates `~/Library/Logs/matrix-agent/auth-token` on
    /// first start (mode 0600). Native apps read it directly so local auth does
    /// not require a manual token.
    private static func localAuthToken() -> String? {
        let url = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/Logs/matrix-agent/auth-token")
        guard let raw = try? String(contentsOf: url, encoding: .utf8) else {
            return nil
        }
        let token = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        return token.isEmpty ? nil : token
    }
}

public actor OmniAPIClient {
    private let config: OmniServerConfiguration
    private let session: URLSession
    private let decoder: JSONDecoder
    private let encoder: JSONEncoder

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
        let url = config.baseURL.appendingPathComponent("health")
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        applyAuth(&request)
        let (data, response) = try await session.data(for: request)
        try validateHTTP(response)
        return try decoder.decode(OmniHealthStatus.self, from: data)
    }

    public func listSessions(mode: InteractionMode? = nil) async throws -> [OmniSession] {
        struct Response: Decodable { let sessions: [OmniSession] }
        var components = URLComponents(
            url: config.baseURL.appendingPathComponent("api/v1/sessions"),
            resolvingAgainstBaseURL: false
        )!
        if let mode {
            components.queryItems = [URLQueryItem(name: "mode", value: mode.rawValue)]
        }
        var request = URLRequest(url: components.url!)
        request.httpMethod = "GET"
        applyAuth(&request)

        let (data, response) = try await session.data(for: request)
        try validateHTTP(response)
        return try decoder.decode(Response.self, from: data).sessions
    }

    public func getSession(
        sessionId: String
    ) async throws -> (session: OmniSession, messages: [OmniMessage], activeStream: ActiveStreamSnapshot?) {
        struct Response: Decodable {
            let session: OmniSession
            let messages: [OmniMessage]
            let activeStream: ActiveStreamSnapshot?
        }
        let url = config.baseURL.appendingPathComponent("api/v1/sessions/\(sessionId)")
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        applyAuth(&request)
        let (data, response) = try await session.data(for: request)
        try validateHTTP(response)
        let decoded = try decoder.decode(Response.self, from: data)
        return (decoded.session, decoded.messages, decoded.activeStream)
    }

    public func createSession(
        mode: InteractionMode,
        title: String? = nil,
        workspacePath: String? = nil,
        modelTier: ModelTier = .local
    ) async throws -> OmniSession {
        struct Payload: Encodable {
            let mode: InteractionMode
            let title: String?
            let workspacePath: String?
            let modelTier: ModelTier
        }
        struct Response: Decodable { let session: OmniSession }

        let url = config.baseURL.appendingPathComponent("api/v1/sessions")
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        applyAuth(&request)
        request.httpBody = try encoder.encode(
            Payload(mode: mode, title: title, workspacePath: workspacePath, modelTier: modelTier)
        )

        let (data, response) = try await session.data(for: request)
        try validateHTTP(response)
        return try decoder.decode(Response.self, from: data).session
    }

    public func renameSession(sessionId: String, title: String) async throws -> OmniSession {
        struct Payload: Encodable { let title: String }
        struct Response: Decodable { let session: OmniSession }

        let url = config.baseURL.appendingPathComponent("api/v1/sessions/\(sessionId)")
        var request = URLRequest(url: url)
        request.httpMethod = "PATCH"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        applyAuth(&request)
        request.httpBody = try encoder.encode(Payload(title: title))

        let (data, response) = try await session.data(for: request)
        try validateHTTP(response)
        return try decoder.decode(Response.self, from: data).session
    }

    public func updateSessionWorkspace(sessionId: String, workspacePath: String) async throws -> OmniSession {
        struct Payload: Encodable { let workspacePath: String }
        struct Response: Decodable { let session: OmniSession }

        let url = config.baseURL.appendingPathComponent("api/v1/sessions/\(sessionId)")
        var request = URLRequest(url: url)
        request.httpMethod = "PATCH"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        applyAuth(&request)
        request.httpBody = try encoder.encode(Payload(workspacePath: workspacePath))

        let (data, response) = try await session.data(for: request)
        try validateHTTP(response)
        return try decoder.decode(Response.self, from: data).session
    }

    public func deleteSession(sessionId: String) async throws {
        let url = config.baseURL.appendingPathComponent("api/v1/sessions/\(sessionId)")
        var request = URLRequest(url: url)
        request.httpMethod = "DELETE"
        applyAuth(&request)
        let (_, response) = try await session.data(for: request)
        try validateHTTP(response)
    }

    public func sendMessage(
        sessionId: String,
        content: String,
        platform: ClientPlatform,
        modelTier: ModelTier? = nil,
        localModelId: String? = nil,
        context: PromptContext? = nil
    ) async throws -> String {
        struct Payload: Encodable {
            let content: String
            let platform: ClientPlatform
            let modelTier: ModelTier?
            let localModelId: String?
            let context: PromptContext?
        }
        struct Response: Decodable {
            let accepted: Bool
            let messageId: String
        }

        let url = config.baseURL.appendingPathComponent("api/v1/sessions/\(sessionId)/messages")
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        applyAuth(&request)
        request.httpBody = try encoder.encode(
            Payload(
                content: content,
                platform: platform,
                modelTier: modelTier,
                localModelId: localModelId,
                context: context
            )
        )

        let (data, response) = try await session.data(for: request)
        try validateHTTP(response)
        return try decoder.decode(Response.self, from: data).messageId
    }

    public func abortSession(sessionId: String) async throws {
        let url = config.baseURL.appendingPathComponent("api/v1/sessions/\(sessionId)/abort")
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        applyAuth(&request)
        let (_, response) = try await session.data(for: request)
        try validateHTTP(response)
    }

    public func truncateSession(sessionId: String, keepCount: Int) async throws {
        struct Payload: Encodable { let keepCount: Int }
        let url = config.baseURL.appendingPathComponent("api/v1/sessions/\(sessionId)/truncate")
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        applyAuth(&request)
        request.httpBody = try encoder.encode(Payload(keepCount: keepCount))
        let (_, response) = try await session.data(for: request)
        try validateHTTP(response)
    }

    public func listWorkspaces(dir: String? = nil) async throws -> WorkspaceListResponse {
        var components = URLComponents(
            url: config.baseURL.appendingPathComponent("api/v1/workspaces"),
            resolvingAgainstBaseURL: false
        )!
        if let dir, !dir.isEmpty {
            components.queryItems = [URLQueryItem(name: "dir", value: dir)]
        }
        var request = URLRequest(url: components.url!)
        request.httpMethod = "GET"
        applyAuth(&request)
        let (data, response) = try await session.data(for: request)
        try validateHTTP(response)
        return try decoder.decode(WorkspaceListResponse.self, from: data)
    }

    public func listPendingApprovals() async throws -> [ApprovalRequest] {
        struct Response: Decodable { let approvals: [ApprovalRequest] }
        let url = config.baseURL.appendingPathComponent("api/v1/approvals/pending")
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        applyAuth(&request)
        let (data, response) = try await session.data(for: request)
        try validateHTTP(response)
        return try decoder.decode(Response.self, from: data).approvals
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

        let url = config.baseURL.appendingPathComponent("api/v1/approvals/\(approvalId)/decision")
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        applyAuth(&request)
        request.httpBody = try encoder.encode(
            Payload(decision: decision, platform: platform, reason: reason)
        )

        let (data, response) = try await session.data(for: request)
        try validateHTTP(response)
        return try decoder.decode(Response.self, from: data).approval
    }

    // MARK: - OpenCode Question Forms

    public func listForms(sessionId: String) async throws -> [FormRequest] {
        struct Response: Decodable { let forms: [FormRequest] }
        let url = config.baseURL.appendingPathComponent("api/v1/sessions/\(sessionId)/forms")
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        applyAuth(&request)
        let (data, response) = try await session.data(for: request)
        try validateHTTP(response)
        return try decoder.decode(Response.self, from: data).forms
    }

    public func replyForm(
        sessionId: String,
        formId: String,
        answer: [String: FormAnswerValue]
    ) async throws {
        struct Payload: Encodable { let answer: [String: FormAnswerValue] }
        let url = config.baseURL
            .appendingPathComponent("api/v1/sessions/\(sessionId)/forms/\(formId)/reply")
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        applyAuth(&request)
        request.httpBody = try encoder.encode(Payload(answer: answer))

        let (_, response) = try await session.data(for: request)
        try validateHTTP(response)
    }

    public func cancelForm(sessionId: String, formId: String) async throws {
        let url = config.baseURL
            .appendingPathComponent("api/v1/sessions/\(sessionId)/forms/\(formId)/cancel")
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        applyAuth(&request)
        request.httpBody = Data("{}".utf8)

        let (_, response) = try await session.data(for: request)
        try validateHTTP(response)
    }

    // MARK: - Mastra Memory (Working Memory + pgvector Semantic Recall)

    public func getWorkingMemory() async throws -> String {
        struct Response: Decodable { let content: String? }
        let url = config.baseURL.appendingPathComponent("api/v1/memory/working")
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        applyAuth(&request)
        let (data, response) = try await session.data(for: request)
        try validateHTTP(response)
        return try decoder.decode(Response.self, from: data).content ?? ""
    }

    public func updateWorkingMemory(_ content: String) async throws {
        struct Payload: Encodable { let content: String }
        let url = config.baseURL.appendingPathComponent("api/v1/memory/working")
        var request = URLRequest(url: url)
        request.httpMethod = "PUT"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        applyAuth(&request)
        request.httpBody = try encoder.encode(Payload(content: content))
        let (_, response) = try await session.data(for: request)
        try validateHTTP(response)
    }

    public func searchMemories(query: String, limit: Int = 8) async throws -> [MemorySearchHit] {
        struct Response: Decodable { let memories: [MemorySearchHit]? }
        var components = URLComponents(
            url: config.baseURL.appendingPathComponent("api/v1/memory/search"),
            resolvingAgainstBaseURL: false
        )!
        components.queryItems = [
            URLQueryItem(name: "q", value: query),
            URLQueryItem(name: "limit", value: String(limit))
        ]
        var request = URLRequest(url: components.url!)
        request.httpMethod = "GET"
        applyAuth(&request)
        let (data, response) = try await session.data(for: request)
        try validateHTTP(response)
        return try decoder.decode(Response.self, from: data).memories ?? []
    }

    // MARK: - Mastra vNext Workflows (with suspend/resume)

    public func listWorkflows() async throws -> [WorkflowSummary] {
        struct Response: Decodable { let workflows: [WorkflowSummary]? }
        let url = config.baseURL.appendingPathComponent("api/v1/workflows")
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        applyAuth(&request)
        let (data, response) = try await session.data(for: request)
        try validateHTTP(response)
        return try decoder.decode(Response.self, from: data).workflows ?? []
    }

    public func runWorkflow(
        id: String,
        modelTier: ModelTier,
        autoSave: Bool? = nil,
        workspacePath: String? = nil
    ) async throws -> WorkflowRunResult {
        struct Payload: Encodable {
            let modelTier: ModelTier
            let autoSave: Bool?
            let workspacePath: String?
        }
        let url = config.baseURL.appendingPathComponent("api/v1/workflows/\(id)/run")
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        applyAuth(&request)
        request.httpBody = try encoder.encode(
            Payload(modelTier: modelTier, autoSave: autoSave, workspacePath: workspacePath)
        )
        let (data, response) = try await session.data(for: request)
        try validateHTTP(response)
        return try decoder.decode(WorkflowRunResult.self, from: data)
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
            let stepId: String
            let resumeData: ResumeData
        }
        let url = config.baseURL.appendingPathComponent("api/v1/workflows/\(id)/runs/\(runId)/resume")
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        applyAuth(&request)
        request.httpBody = try encoder.encode(
            Payload(stepId: stepId, resumeData: ResumeData(approved: approved, customTitle: customTitle))
        )
        let (data, response) = try await session.data(for: request)
        try validateHTTP(response)
        return try decoder.decode(WorkflowRunResult.self, from: data)
    }

    // MARK: - Mastra RAG Knowledge Base

    public func listRagDocuments(limit: Int = 100) async throws -> (stats: RagStats, documents: [RagDocumentSummary]) {
        struct Response: Decodable {
            let stats: RagStats
            let documents: [RagDocumentSummary]
        }
        var components = URLComponents(
            url: config.baseURL.appendingPathComponent("api/v1/rag/documents"),
            resolvingAgainstBaseURL: false
        )!
        components.queryItems = [URLQueryItem(name: "limit", value: String(limit))]
        var request = URLRequest(url: components.url!)
        request.httpMethod = "GET"
        applyAuth(&request)
        let (data, response) = try await session.data(for: request)
        try validateHTTP(response)
        let decoded = try decoder.decode(Response.self, from: data)
        return (decoded.stats, decoded.documents)
    }

    public func ingestRagPath(path: String, recursive: Bool = true, maxFiles: Int = 60) async throws -> RagIngestPathResult {
        struct Payload: Encodable {
            let path: String
            let recursive: Bool
            let maxFiles: Int
        }
        let url = config.baseURL.appendingPathComponent("api/v1/rag/ingest")
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        applyAuth(&request)
        request.httpBody = try encoder.encode(Payload(path: path, recursive: recursive, maxFiles: maxFiles))
        let (data, response) = try await session.data(for: request)
        try validateHTTP(response)
        return try decoder.decode(RagIngestPathResult.self, from: data)
    }

    public func ingestRagText(title: String, content: String, docType: String = "markdown") async throws -> RagIngestTextResult {
        struct Payload: Encodable {
            let title: String
            let content: String
            let docType: String
        }
        let url = config.baseURL.appendingPathComponent("api/v1/rag/ingest")
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        applyAuth(&request)
        request.httpBody = try encoder.encode(Payload(title: title, content: content, docType: docType))
        let (data, response) = try await session.data(for: request)
        try validateHTTP(response)
        return try decoder.decode(RagIngestTextResult.self, from: data)
    }

    public func queryRag(query: String, topK: Int = 5) async throws -> [RagSearchHit] {
        struct Payload: Encodable {
            let query: String
            let topK: Int
        }
        struct Response: Decodable {
            let results: [RagSearchHit]
        }
        let url = config.baseURL.appendingPathComponent("api/v1/rag/query")
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        applyAuth(&request)
        request.httpBody = try encoder.encode(Payload(query: query, topK: topK))
        let (data, response) = try await session.data(for: request)
        try validateHTTP(response)
        return try decoder.decode(Response.self, from: data).results
    }

    public func deleteRagDocument(id: String) async throws {
        let encoded = id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? id
        let url = config.baseURL.appendingPathComponent("api/v1/rag/documents/\(encoded)")
        var request = URLRequest(url: url)
        request.httpMethod = "DELETE"
        applyAuth(&request)
        let (_, response) = try await session.data(for: request)
        try validateHTTP(response)
    }

    // MARK: - Mastra Agent Network, Evals & OTel Telemetry

    public func listNetworkAgents() async throws -> [SpecialistAgentInfo] {
        struct Response: Decodable { let agents: [SpecialistAgentInfo] }
        let url = config.baseURL.appendingPathComponent("api/v1/network/agents")
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        applyAuth(&request)
        let (data, response) = try await session.data(for: request)
        try validateHTTP(response)
        return try decoder.decode(Response.self, from: data).agents
    }

    public func runNetworkTask(task: String, modelTier: ModelTier) async throws -> AgentNetworkRunResult {
        struct Payload: Encodable {
            let task: String
            let modelTier: ModelTier
        }
        let url = config.baseURL.appendingPathComponent("api/v1/network/run")
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        applyAuth(&request)
        request.httpBody = try encoder.encode(Payload(task: task, modelTier: modelTier))
        let (data, response) = try await session.data(for: request)
        try validateHTTP(response)
        return try decoder.decode(AgentNetworkRunResult.self, from: data)
    }

    public func getEvalsSummary(limit: Int = 20) async throws -> EvalSummary {
        var components = URLComponents(
            url: config.baseURL.appendingPathComponent("api/v1/evals"),
            resolvingAgainstBaseURL: false
        )!
        components.queryItems = [URLQueryItem(name: "limit", value: String(limit))]
        var request = URLRequest(url: components.url!)
        request.httpMethod = "GET"
        applyAuth(&request)
        let (data, response) = try await session.data(for: request)
        try validateHTTP(response)
        return try decoder.decode(EvalSummary.self, from: data)
    }

    public func getTelemetryTraces(limit: Int = 30) async throws -> (summary: TelemetrySummary, spans: [TelemetrySpanRecord]) {
        struct Response: Decodable {
            let summary: TelemetrySummary
            let spans: [TelemetrySpanRecord]
        }
        var components = URLComponents(
            url: config.baseURL.appendingPathComponent("api/v1/telemetry/traces"),
            resolvingAgainstBaseURL: false
        )!
        components.queryItems = [URLQueryItem(name: "limit", value: String(limit))]
        var request = URLRequest(url: components.url!)
        request.httpMethod = "GET"
        applyAuth(&request)
        let (data, response) = try await session.data(for: request)
        try validateHTTP(response)
        let decoded = try decoder.decode(Response.self, from: data)
        return (decoded.summary, decoded.spans)
    }

    private func applyAuth(_ request: inout URLRequest) {
        if let token = config.authToken, !token.isEmpty {
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }
    }

    private func validateHTTP(_ response: URLResponse) throws {
        guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
            throw URLError(.badServerResponse)
        }
    }
}
