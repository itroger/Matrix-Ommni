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
        try validateHTTP(response, data: data)
        return try decoder.decode(OmniHealthStatus.self, from: data)
    }

    public func listSessions(mode: InteractionMode? = nil) async throws -> [OmniSession] {
        struct Response: Decodable { let sessions: [OmniSession] }
        let queryItems = mode.map { [URLQueryItem(name: "mode", value: $0.rawValue)] }
        let url = try makeURL(path: "api/v1/sessions", queryItems: queryItems)
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        applyAuth(&request)

        let (data, response) = try await session.data(for: request)
        try validateHTTP(response, data: data)
        return try decoder.decode(Response.self, from: data).sessions
    }

    public func getSession(
        sessionId: String
    ) async throws -> (
        session: OmniSession,
        messages: [OmniMessage],
        activeStream: ActiveStreamSnapshot?,
        queuedTurns: [QueuedTurnSnapshot]?
    ) {
        struct Response: Decodable {
            let session: OmniSession
            let messages: [OmniMessage]
            let activeStream: ActiveStreamSnapshot?
            let queuedTurns: [QueuedTurnSnapshot]?
        }
        let url = config.baseURL.appendingPathComponent("api/v1/sessions/\(sessionId)")
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        applyAuth(&request)
        let (data, response) = try await session.data(for: request)
        try validateHTTP(response, data: data)
        let decoded = try decoder.decode(Response.self, from: data)
        return (decoded.session, decoded.messages, decoded.activeStream, decoded.queuedTurns)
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
        try validateHTTP(response, data: data)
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
        try validateHTTP(response, data: data)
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
        try validateHTTP(response, data: data)
        return try decoder.decode(Response.self, from: data).session
    }

    public func deleteSession(sessionId: String) async throws {
        let url = config.baseURL.appendingPathComponent("api/v1/sessions/\(sessionId)")
        var request = URLRequest(url: url)
        request.httpMethod = "DELETE"
        applyAuth(&request)
        let (data, response) = try await session.data(for: request)
        try validateHTTP(response, data: data)
    }

    public func sendMessage(
        sessionId: String,
        content: String,
        platform: ClientPlatform,
        modelTier: ModelTier? = nil,
        localModelId: String? = nil,
        context: PromptContext? = nil,
        attachments: [ChatAttachment]? = nil
    ) async throws -> String {
        struct Payload: Encodable {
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
                context: context,
                attachments: attachments
            )
        )

        let (data, response) = try await session.data(for: request)
        try validateHTTP(response, data: data)
        return try decoder.decode(Response.self, from: data).messageId
    }

    public func abortSession(sessionId: String) async throws {
        let url = config.baseURL.appendingPathComponent("api/v1/sessions/\(sessionId)/abort")
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        applyAuth(&request)
        let (data, response) = try await session.data(for: request)
        try validateHTTP(response, data: data)
    }

    public func truncateSession(sessionId: String, keepCount: Int) async throws {
        struct Payload: Encodable { let keepCount: Int }
        let url = config.baseURL.appendingPathComponent("api/v1/sessions/\(sessionId)/truncate")
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        applyAuth(&request)
        request.httpBody = try encoder.encode(Payload(keepCount: keepCount))
        let (data, response) = try await session.data(for: request)
        try validateHTTP(response, data: data)
    }

    public func listWorkspaces(dir: String? = nil) async throws -> WorkspaceListResponse {
        let queryItems = dir.flatMap { $0.isEmpty ? nil : [URLQueryItem(name: "dir", value: $0)] }
        let url = try makeURL(path: "api/v1/workspaces", queryItems: queryItems)
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        applyAuth(&request)
        let (data, response) = try await session.data(for: request)
        try validateHTTP(response, data: data)
        return try decoder.decode(WorkspaceListResponse.self, from: data)
    }

    public func listPendingApprovals() async throws -> [ApprovalRequest] {
        struct Response: Decodable { let approvals: [ApprovalRequest] }
        let url = config.baseURL.appendingPathComponent("api/v1/approvals/pending")
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        applyAuth(&request)
        let (data, response) = try await session.data(for: request)
        try validateHTTP(response, data: data)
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
        try validateHTTP(response, data: data)
        return try decoder.decode(Response.self, from: data).approval
    }

    // MARK: - MCP Catalog (Matrix Chat registry + OpenCode servers)

    /// Matrix Chat MCP registry tools (Chat mode's tool source). Mirrors
    /// client-sdk `listMCPTools`.
    public func listMCPTools() async throws -> [MCPToolSummary] {
        struct Response: Decodable { let tools: [MCPToolSummary] }
        let url = config.baseURL.appendingPathComponent("api/v1/mcp/tools")
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        applyAuth(&request)
        let (data, response) = try await session.data(for: request)
        try validateHTTP(response, data: data)
        return try decoder.decode(Response.self, from: data).tools
    }

    /// OpenCode-native MCP servers (Code mode's tool source), scoped to the
    /// given workspace when provided. Mirrors client-sdk `listOpenCodeMCP`.
    public func listOpenCodeMCP(workspacePath: String? = nil) async throws -> [OpenCodeMCPServer] {
        struct Response: Decodable { let servers: [OpenCodeMCPServer] }
        let queryItems = workspacePath.flatMap { $0.isEmpty ? nil : [URLQueryItem(name: "workspace", value: $0)] }
        let url = try makeURL(path: "api/v1/opencode/mcp", queryItems: queryItems)
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        applyAuth(&request)
        let (data, response) = try await session.data(for: request)
        try validateHTTP(response, data: data)
        return try decoder.decode(Response.self, from: data).servers
    }

    public func listOpenCodeCommands(workspacePath: String? = nil) async throws -> [OpenCodeCommandInfo] {
        struct Response: Decodable { let commands: [OpenCodeCommandInfo] }
        let queryItems = workspacePath.flatMap { $0.isEmpty ? nil : [URLQueryItem(name: "workspace", value: $0)] }
        let url = try makeURL(path: "api/v1/opencode/commands", queryItems: queryItems)
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        applyAuth(&request)
        let (data, response) = try await session.data(for: request)
        try validateHTTP(response, data: data)
        return try decoder.decode(Response.self, from: data).commands
    }

    public func listOpenCodeSkills(workspacePath: String? = nil) async throws -> [OpenCodeSkillInfo] {
        struct Response: Decodable { let skills: [OpenCodeSkillInfo] }
        let queryItems = workspacePath.flatMap { $0.isEmpty ? nil : [URLQueryItem(name: "workspace", value: $0)] }
        let url = try makeURL(path: "api/v1/opencode/skills", queryItems: queryItems)
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        applyAuth(&request)
        let (data, response) = try await session.data(for: request)
        try validateHTTP(response, data: data)
        return try decoder.decode(Response.self, from: data).skills
    }

    public func readOpenCodeSkillFile(
        skillId: String,
        path: String,
        workspacePath: String? = nil
    ) async throws -> OpenCodeFileReadResult {
        var queryItems = [URLQueryItem(name: "path", value: path)]
        if let workspacePath, !workspacePath.isEmpty {
            queryItems.append(URLQueryItem(name: "workspace", value: workspacePath))
        }
        let encodedId = skillId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? skillId
        let url = try makeURL(path: "api/v1/opencode/skills/\(encodedId)/file", queryItems: queryItems)
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        applyAuth(&request)
        let (data, response) = try await session.data(for: request)
        try validateHTTP(response, data: data)
        return try decoder.decode(OpenCodeFileReadResult.self, from: data)
    }

    public func listOpenCodeReferences(workspacePath: String? = nil) async throws -> [OpenCodeReferenceInfo] {
        struct Response: Decodable { let references: [OpenCodeReferenceInfo] }
        let queryItems = workspacePath.flatMap { $0.isEmpty ? nil : [URLQueryItem(name: "workspace", value: $0)] }
        let url = try makeURL(path: "api/v1/opencode/references", queryItems: queryItems)
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        applyAuth(&request)
        let (data, response) = try await session.data(for: request)
        try validateHTTP(response, data: data)
        return try decoder.decode(Response.self, from: data).references
    }

    public func findOpenCodeFiles(
        query: String,
        type: String? = nil,
        limit: Int? = nil,
        workspacePath: String? = nil
    ) async throws -> [OpenCodeFsEntry] {
        struct Response: Decodable { let entries: [OpenCodeFsEntry] }
        var queryItems = [URLQueryItem(name: "query", value: query)]
        if let type, !type.isEmpty {
            queryItems.append(URLQueryItem(name: "type", value: type))
        }
        if let limit {
            queryItems.append(URLQueryItem(name: "limit", value: String(limit)))
        }
        if let workspacePath, !workspacePath.isEmpty {
            queryItems.append(URLQueryItem(name: "workspace", value: workspacePath))
        }
        let url = try makeURL(path: "api/v1/opencode/fs/find", queryItems: queryItems)
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        applyAuth(&request)
        let (data, response) = try await session.data(for: request)
        try validateHTTP(response, data: data)
        return try decoder.decode(Response.self, from: data).entries
    }

    public func listOpenCodeFiles(
        path: String? = nil,
        workspacePath: String? = nil
    ) async throws -> [OpenCodeFsEntry] {
        struct Response: Decodable { let entries: [OpenCodeFsEntry] }
        var queryItems: [URLQueryItem] = []
        if let path, !path.isEmpty {
            queryItems.append(URLQueryItem(name: "path", value: path))
        }
        if let workspacePath, !workspacePath.isEmpty {
            queryItems.append(URLQueryItem(name: "workspace", value: workspacePath))
        }
        let url = try makeURL(
            path: "api/v1/opencode/fs/list",
            queryItems: queryItems.isEmpty ? nil : queryItems
        )
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        applyAuth(&request)
        let (data, response) = try await session.data(for: request)
        try validateHTTP(response, data: data)
        return try decoder.decode(Response.self, from: data).entries
    }

    public func readOpenCodeFile(
        path: String,
        workspacePath: String? = nil
    ) async throws -> OpenCodeFileReadResult {
        var queryItems = [URLQueryItem(name: "path", value: path)]
        if let workspacePath, !workspacePath.isEmpty {
            queryItems.append(URLQueryItem(name: "workspace", value: workspacePath))
        }
        let url = try makeURL(path: "api/v1/opencode/fs/read", queryItems: queryItems)
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        applyAuth(&request)
        let (data, response) = try await session.data(for: request)
        try validateHTTP(response, data: data)
        return try decoder.decode(OpenCodeFileReadResult.self, from: data)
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
        let url = try makeURL(path: "api/v1/opencode/fs/write")
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        applyAuth(&request)
        request.httpBody = try encoder.encode(
            Payload(workspace: workspacePath, path: path, content: content, encoding: encoding)
        )
        let (data, response) = try await session.data(for: request)
        try validateHTTP(response, data: data)
        return try decoder.decode(OpenCodeFsWriteResult.self, from: data)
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
        let url = try makeURL(path: "api/v1/sessions/\(encodedId)/command")
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        applyAuth(&request)
        request.httpBody = try encoder.encode(
            Payload(
                name: name,
                text: text,
                platform: platform,
                modelTier: modelTier,
                localModelId: localModelId
            )
        )
        let (data, response) = try await session.data(for: request)
        try validateHTTP(response, data: data)
        return try decoder.decode(SessionCommandResponse.self, from: data)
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
        let url = try makeURL(path: "api/v1/sessions/\(encodedId)/skill")
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        applyAuth(&request)
        request.httpBody = try encoder.encode(
            Payload(
                id: id,
                resume: resume,
                platform: platform,
                modelTier: modelTier,
                localModelId: localModelId
            )
        )
        let (data, response) = try await session.data(for: request)
        try validateHTTP(response, data: data)
        return try decoder.decode(SessionSkillResponse.self, from: data)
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
        let url = config.baseURL.appendingPathComponent("api/v1/push/device-token")
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        applyAuth(&request)
        request.httpBody = try encoder.encode(
            Payload(
                platform: platform,
                deviceToken: deviceToken.map { String(format: "%02x", $0) }.joined(),
                liveActivityToken: liveActivityToken.map { $0.map { String(format: "%02x", $0) }.joined() }
            )
        )

        let (data, response) = try await session.data(for: request)
        try validateHTTP(response, data: data)
    }

    // MARK: - OpenCode Question Forms

    public func listForms(sessionId: String) async throws -> [FormRequest] {
        struct Response: Decodable { let forms: [FormRequest] }
        let url = config.baseURL.appendingPathComponent("api/v1/sessions/\(sessionId)/forms")
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        applyAuth(&request)
        let (data, response) = try await session.data(for: request)
        try validateHTTP(response, data: data)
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

        let (data, response) = try await session.data(for: request)
        try validateHTTP(response, data: data)
    }

    public func cancelForm(sessionId: String, formId: String) async throws {
        let url = config.baseURL
            .appendingPathComponent("api/v1/sessions/\(sessionId)/forms/\(formId)/cancel")
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        applyAuth(&request)
        request.httpBody = Data("{}".utf8)

        let (data, response) = try await session.data(for: request)
        try validateHTTP(response, data: data)
    }

    // MARK: - Mastra Memory (Working Memory + pgvector Semantic Recall)

    public func getWorkingMemory() async throws -> String {
        struct Response: Decodable { let content: String? }
        let url = config.baseURL.appendingPathComponent("api/v1/memory/working")
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        applyAuth(&request)
        let (data, response) = try await session.data(for: request)
        try validateHTTP(response, data: data)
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
        let (data, response) = try await session.data(for: request)
        try validateHTTP(response, data: data)
    }

    public func searchMemories(query: String, limit: Int = 8) async throws -> [MemorySearchHit] {
        struct Response: Decodable { let memories: [MemorySearchHit]? }
        let url = try makeURL(
            path: "api/v1/memory/search",
            queryItems: [
                URLQueryItem(name: "q", value: query),
                URLQueryItem(name: "limit", value: String(limit)),
            ]
        )
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        applyAuth(&request)
        let (data, response) = try await session.data(for: request)
        try validateHTTP(response, data: data)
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
        try validateHTTP(response, data: data)
        return try decoder.decode(Response.self, from: data).workflows ?? []
    }

    public func runWorkflow(
        id: String,
        modelTier: ModelTier,
        workspacePath: String? = nil
    ) async throws -> WorkflowRunResult {
        struct Payload: Encodable {
            let modelTier: ModelTier
            let workspacePath: String?
        }
        let url = config.baseURL.appendingPathComponent("api/v1/workflows/\(id)/run")
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        applyAuth(&request)
        request.httpBody = try encoder.encode(
            Payload(modelTier: modelTier, workspacePath: workspacePath)
        )
        let (data, response) = try await session.data(for: request)
        try validateHTTP(response, data: data)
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
        try validateHTTP(response, data: data)
        return try decoder.decode(WorkflowRunResult.self, from: data)
    }

    // MARK: - Mastra RAG Knowledge Base

    public func listRagDocuments(limit: Int = 100) async throws -> (stats: RagStats, documents: [RagDocumentSummary]) {
        struct Response: Decodable {
            let stats: RagStats
            let documents: [RagDocumentSummary]
        }
        let url = try makeURL(
            path: "api/v1/rag/documents",
            queryItems: [URLQueryItem(name: "limit", value: String(limit))]
        )
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        applyAuth(&request)
        let (data, response) = try await session.data(for: request)
        try validateHTTP(response, data: data)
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
        try validateHTTP(response, data: data)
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
        try validateHTTP(response, data: data)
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
        try validateHTTP(response, data: data)
        return try decoder.decode(Response.self, from: data).results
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
        components.percentEncodedPath = "\(basePath)/api/v1/rag/documents/\(encoded)"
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
        let url = config.baseURL.appendingPathComponent("api/v1/network/agents")
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        applyAuth(&request)
        let (data, response) = try await session.data(for: request)
        try validateHTTP(response, data: data)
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
        try validateHTTP(response, data: data)
        return try decoder.decode(AgentNetworkRunResult.self, from: data)
    }

    public func getEvalsSummary(limit: Int = 20) async throws -> EvalSummary {
        let url = try makeURL(
            path: "api/v1/evals",
            queryItems: [URLQueryItem(name: "limit", value: String(limit))]
        )
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        applyAuth(&request)
        let (data, response) = try await session.data(for: request)
        try validateHTTP(response, data: data)
        return try decoder.decode(EvalSummary.self, from: data)
    }

    public func getTelemetryTraces(limit: Int = 30) async throws -> (summary: TelemetrySummary, spans: [TelemetrySpanRecord]) {
        struct Response: Decodable {
            let summary: TelemetrySummary
            let spans: [TelemetrySpanRecord]
        }
        let url = try makeURL(
            path: "api/v1/telemetry/traces",
            queryItems: [URLQueryItem(name: "limit", value: String(limit))]
        )
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        applyAuth(&request)
        let (data, response) = try await session.data(for: request)
        try validateHTTP(response, data: data)
        let decoded = try decoder.decode(Response.self, from: data)
        return (decoded.summary, decoded.spans)
    }

    // MARK: - Agent-server Log Streams (~/Library/Logs/matrix-agent)

    /// Catalog of agent-server log files (manual-start combined log plus the
    /// launchd stdout/stderr pair). Mirrors client-sdk `getLogsCatalog`.
    public func getLogsCatalog() async throws -> LogsCatalog {
        let url = config.baseURL.appendingPathComponent("api/v1/logs")
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        applyAuth(&request)
        let (data, response) = try await session.data(for: request)
        try validateHTTP(response, data: data)
        return try decoder.decode(LogsCatalog.self, from: data)
    }

    /// Tail of one agent-server log stream. The server caps the window
    /// (at most 5000 lines, at least 50). Mirrors client-sdk `getLogTail`.
    public func getLogTail(stream: String, lines: Int = 500) async throws -> LogTailResponse {
        let url = try makeURL(
            path: "api/v1/logs/tail",
            queryItems: [
                URLQueryItem(name: "stream", value: stream),
                URLQueryItem(name: "lines", value: String(lines)),
            ]
        )
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        applyAuth(&request)
        let (data, response) = try await session.data(for: request)
        try validateHTTP(response, data: data)
        return try decoder.decode(LogTailResponse.self, from: data)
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
