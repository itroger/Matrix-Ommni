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
    private static let matrixResourceId = "matrix-default-user"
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
        let url = try makeURL(path: "api/mastra/matrix/sessions", queryItems: queryItems)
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
        let url = config.baseURL.appendingPathComponent("api/mastra/matrix/sessions/\(sessionId)")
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

        let url = config.baseURL.appendingPathComponent("api/mastra/matrix/sessions")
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

        let url = config.baseURL.appendingPathComponent("api/mastra/matrix/sessions/\(sessionId)")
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

        let url = config.baseURL.appendingPathComponent("api/mastra/matrix/sessions/\(sessionId)")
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
        let url = config.baseURL.appendingPathComponent("api/mastra/matrix/sessions/\(sessionId)")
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

        let url = config.baseURL.appendingPathComponent("api/mastra/matrix/sessions/\(sessionId)/messages")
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
        let url = config.baseURL.appendingPathComponent("api/mastra/matrix/sessions/\(sessionId)/abort")
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        applyAuth(&request)
        let (data, response) = try await session.data(for: request)
        try validateHTTP(response, data: data)
    }

    public func truncateSession(sessionId: String, keepCount: Int) async throws {
        struct Payload: Encodable { let keepCount: Int }
        let url = config.baseURL.appendingPathComponent("api/mastra/matrix/sessions/\(sessionId)/truncate")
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
        let url = try makeURL(path: "api/mastra/matrix/workspaces", queryItems: queryItems)
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        applyAuth(&request)
        let (data, response) = try await session.data(for: request)
        try validateHTTP(response, data: data)
        return try decoder.decode(WorkspaceListResponse.self, from: data)
    }

    public func listPendingApprovals() async throws -> [ApprovalRequest] {
        struct Response: Decodable { let approvals: [ApprovalRequest] }
        let url = config.baseURL.appendingPathComponent("api/mastra/matrix/approvals/pending")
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

        let url = config.baseURL.appendingPathComponent("api/mastra/matrix/approvals/\(approvalId)/decision")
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
        let url = config.baseURL.appendingPathComponent("api/mastra/matrix/mcp/tools")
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
        let url = try makeURL(path: "api/mastra/matrix/opencode/mcp", queryItems: queryItems)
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
        let url = try makeURL(path: "api/mastra/matrix/opencode/commands", queryItems: queryItems)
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
        let url = try makeURL(path: "api/mastra/matrix/opencode/skills", queryItems: queryItems)
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        applyAuth(&request)
        let (data, response) = try await session.data(for: request)
        try validateHTTP(response, data: data)
        return try decoder.decode(Response.self, from: data).skills
    }

    public func listChatWorkspaceSkills() async throws -> [ChatWorkspaceSkillSummary] {
        struct Response: Decodable { let skills: [ChatWorkspaceSkillSummary] }
        let url = try makeURL(path: "api/mastra/matrix/chat/workspace/skills")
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
        let url = try makeURL(path: "api/mastra/matrix/opencode/skills/\(encodedId)/file", queryItems: queryItems)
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
        let url = try makeURL(path: "api/mastra/matrix/opencode/references", queryItems: queryItems)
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
        let url = try makeURL(path: "api/mastra/matrix/opencode/fs/find", queryItems: queryItems)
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
            path: "api/mastra/matrix/opencode/fs/list",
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
        let url = try makeURL(path: "api/mastra/matrix/opencode/fs/read", queryItems: queryItems)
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
        let url = try makeURL(path: "api/mastra/matrix/opencode/fs/write")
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
        let url = try makeURL(path: "api/mastra/matrix/sessions/\(encodedId)/command")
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
        let url = try makeURL(path: "api/mastra/matrix/sessions/\(encodedId)/skill")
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
        let url = config.baseURL.appendingPathComponent("api/mastra/matrix/push/device-token")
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
        let url = config.baseURL.appendingPathComponent("api/mastra/matrix/sessions/\(sessionId)/forms")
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
            .appendingPathComponent("api/mastra/matrix/sessions/\(sessionId)/forms/\(formId)/reply")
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
            .appendingPathComponent("api/mastra/matrix/sessions/\(sessionId)/forms/\(formId)/cancel")
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        applyAuth(&request)
        request.httpBody = Data("{}".utf8)

        let (data, response) = try await session.data(for: request)
        try validateHTTP(response, data: data)
    }

    // MARK: - Mastra Memory (Working Memory + pgvector Semantic Recall)

    // Working memory + semantic recall are served natively at
    // `/api/mastra/memory/*`; the working-memory anchor thread and resource id
    // are fixed by the server's Matrix memory engine.

    public func getWorkingMemory() async throws -> String {
        struct Response: Decodable { let workingMemory: String? }
        let url = try makeURL(
            path: "api/mastra/memory/threads/\(Self.workingMemoryThreadId)/working-memory",
            queryItems: [
                URLQueryItem(name: "agentId", value: Self.matrixAgentId),
                URLQueryItem(name: "resourceId", value: Self.matrixResourceId),
            ]
        )
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        applyAuth(&request)
        let (data, response) = try await session.data(for: request)
        try validateHTTP(response, data: data)
        return try decoder.decode(Response.self, from: data).workingMemory ?? ""
    }

    public func updateWorkingMemory(_ content: String) async throws {
        struct Payload: Encodable { let workingMemory: String; let resourceId: String }
        let url = try makeURL(
            path: "api/mastra/memory/threads/\(Self.workingMemoryThreadId)/working-memory",
            queryItems: [
                URLQueryItem(name: "agentId", value: Self.matrixAgentId),
                URLQueryItem(name: "resourceId", value: Self.matrixResourceId),
            ]
        )
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        applyAuth(&request)
        request.httpBody = try encoder.encode(
            Payload(workingMemory: content, resourceId: Self.matrixResourceId)
        )
        let (data, response) = try await session.data(for: request)
        try validateHTTP(response, data: data)
    }

    public func searchMemories(query: String, limit: Int = 8) async throws -> [MemorySearchHit] {
        struct Response: Decodable { let results: [MemorySearchHit]? }
        let url = try makeURL(
            path: "api/mastra/memory/search",
            queryItems: [
                URLQueryItem(name: "agentId", value: Self.matrixAgentId),
                URLQueryItem(name: "searchQuery", value: query),
                URLQueryItem(name: "resourceId", value: Self.matrixResourceId),
                URLQueryItem(name: "limit", value: String(limit)),
            ]
        )
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        applyAuth(&request)
        let (data, response) = try await session.data(for: request)
        try validateHTTP(response, data: data)
        return try decoder.decode(Response.self, from: data).results ?? []
    }

    // MARK: - Mastra vNext Workflows (with suspend/resume)

    // Workflow orchestration is served natively at `/api/mastra/workflows/*`:
    // create-run → start/resume (fire-and-forget) → poll the run result.

    /// Native `GET /workflows` returns a record keyed by workflow id; map it to
    /// the Matrix `WorkflowSummary` shape.
    public func listWorkflows() async throws -> [WorkflowSummary] {
        struct Info: Decodable { let name: String?; let description: String? }
        let url = config.baseURL.appendingPathComponent("api/mastra/workflows")
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        applyAuth(&request)
        let (data, response) = try await session.data(for: request)
        try validateHTTP(response, data: data)
        let record = try decoder.decode([String: Info].self, from: data)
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
        let createURL = config.baseURL.appendingPathComponent("api/mastra/workflows/\(id)/create-run")
        var createRequest = URLRequest(url: createURL)
        createRequest.httpMethod = "POST"
        createRequest.setValue("application/json", forHTTPHeaderField: "Content-Type")
        applyAuth(&createRequest)
        createRequest.httpBody = Data("{}".utf8)
        let (createData, createResponse) = try await session.data(for: createRequest)
        try validateHTTP(createResponse, data: createData)
        let runId = try decoder.decode(CreateRunResponse.self, from: createData).runId

        // 2. Start the run (native `start` is fire-and-forget).
        let startURL = try makeURL(
            path: "api/mastra/workflows/\(id)/start",
            queryItems: [URLQueryItem(name: "runId", value: runId)]
        )
        var startRequest = URLRequest(url: startURL)
        startRequest.httpMethod = "POST"
        startRequest.setValue("application/json", forHTTPHeaderField: "Content-Type")
        applyAuth(&startRequest)
        startRequest.httpBody = try encoder.encode(
            StartPayload(inputData: InputData(modelTier: modelTier, workspacePath: workspacePath))
        )
        let (startData, startResponse) = try await session.data(for: startRequest)
        try validateHTTP(startResponse, data: startData)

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
        let url = try makeURL(
            path: "api/mastra/workflows/\(id)/resume",
            queryItems: [URLQueryItem(name: "runId", value: runId)]
        )
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        applyAuth(&request)
        request.httpBody = try encoder.encode(
            Payload(step: stepId, resumeData: ResumeData(approved: approved, customTitle: customTitle))
        )
        let (data, response) = try await session.data(for: request)
        try validateHTTP(response, data: data)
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
        let url = config.baseURL
            .appendingPathComponent("api/mastra/workflows/\(id)/runs/\(runId)")
        var last: NativeRun?
        for attempt in 0..<attempts {
            var request = URLRequest(url: url)
            request.httpMethod = "GET"
            applyAuth(&request)
            let (data, response) = try await session.data(for: request)
            try validateHTTP(response, data: data)
            let run = try decoder.decode(NativeRun.self, from: data)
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
        let url = try makeURL(
            path: "api/mastra/matrix/rag/documents",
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
        let url = config.baseURL.appendingPathComponent("api/mastra/matrix/rag/ingest")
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
        let url = config.baseURL.appendingPathComponent("api/mastra/matrix/rag/ingest")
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
        let url = config.baseURL.appendingPathComponent("api/mastra/matrix/rag/query")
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
        let url = config.baseURL.appendingPathComponent("api/mastra/matrix/network/agents")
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
        let url = config.baseURL.appendingPathComponent("api/mastra/matrix/network/run")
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
            path: "api/mastra/matrix/evals",
            queryItems: [URLQueryItem(name: "limit", value: String(limit))]
        )
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        applyAuth(&request)
        let (data, response) = try await session.data(for: request)
        try validateHTTP(response, data: data)
        return try decoder.decode(EvalSummary.self, from: data)
    }

    /// Native observability traces (`GET /api/mastra/observability/traces`).
    /// The Matrix telemetry summary is derived client-side from the root spans.
    public func getTelemetryTraces(limit: Int = 30) async throws -> (summary: TelemetrySummary, spans: [TelemetrySpanRecord]) {
        struct NativeSpan: Decodable {
            let traceId: String?
            let spanId: String?
            let name: String?
            let spanType: String?
            let status: String?
            let startedAt: String?
            let endedAt: String?
            let error: String?
            let attributes: [String: JSONValue]?
        }
        struct Response: Decodable { let spans: [NativeSpan]? }

        let url = try makeURL(
            path: "api/mastra/observability/traces",
            queryItems: [URLQueryItem(name: "perPage", value: String(limit))]
        )
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        applyAuth(&request)
        let (data, response) = try await session.data(for: request)
        try validateHTTP(response, data: data)
        let native = try decoder.decode(Response.self, from: data).spans ?? []

        let spans: [TelemetrySpanRecord] = native.map { span in
            TelemetrySpanRecord(
                traceId: span.traceId ?? "",
                spanId: span.spanId ?? "",
                name: span.name ?? span.spanType ?? "span",
                status: span.status ?? (span.error == nil ? "ok" : "error"),
                startTime: span.startedAt ?? "",
                durationMs: Self.durationMs(start: span.startedAt, end: span.endedAt),
                attributes: span.attributes ?? [:],
                errorMessage: span.error
            )
        }
        let errorCount = native.filter { $0.error != nil }.count
        let avgDurationMs = spans.isEmpty
            ? 0
            : spans.map(\.durationMs).reduce(0, +) / spans.count
        let summary = TelemetrySummary(
            serviceName: "matrix-agent",
            otelEnabled: false,
            otlpEndpoint: nil,
            totalSpans: spans.count,
            errorCount: errorCount,
            avgDurationMs: avgDurationMs,
            byOperation: [:]
        )
        return (summary, spans)
    }

    /// Parses ISO-8601 span timestamps and returns the duration in milliseconds.
    private static func durationMs(start: String?, end: String?) -> Int {
        guard let start, let end else { return 0 }
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let fallback = ISO8601DateFormatter()
        let startDate = formatter.date(from: start) ?? fallback.date(from: start)
        let endDate = formatter.date(from: end) ?? fallback.date(from: end)
        guard let startDate, let endDate else { return 0 }
        return max(0, Int(endDate.timeIntervalSince(startDate) * 1000))
    }

    // MARK: - Agent-server Log Streams (~/Library/Logs/matrix-agent)

    /// Catalog of agent-server log files (manual-start combined log plus the
    /// launchd stdout/stderr pair). Mirrors client-sdk `getLogsCatalog`.
    public func getLogsCatalog() async throws -> LogsCatalog {
        let url = config.baseURL.appendingPathComponent("api/mastra/matrix/logs")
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
            path: "api/mastra/matrix/logs/tail",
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
