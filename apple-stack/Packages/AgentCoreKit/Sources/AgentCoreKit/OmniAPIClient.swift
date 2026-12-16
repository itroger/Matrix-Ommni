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

/// Thrown before issuing a request when a client-side argument is invalid,
/// so malformed conditional targets can never be sent as unconditional calls.
public struct OmniRequestValidationError: LocalizedError, Sendable, Equatable {
    public let field: String
    public let reason: String

    public init(field: String, reason: String) {
        self.field = field
        self.reason = reason
    }

    public var errorDescription: String? {
        "\(field): \(reason)"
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
    let session: URLSession
    let decoder: JSONDecoder
    let encoder: JSONEncoder

    /// Fixed identifiers used by the server's Matrix memory engine for the
    /// resource-scoped working-memory anchor thread.
    static let matrixAgentId = "matrixChat"
    static let matrixResourceId = "matrix-chat"
    static let workingMemoryThreadId = "matrix-working-memory-anchor"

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

    public struct SendMessageResult: Sendable, Equatable {
        public let messageId: String
        public let deduplicated: Bool

        public init(messageId: String, deduplicated: Bool = false) {
            self.messageId = messageId
            self.deduplicated = deduplicated
        }
    }

    public func sendMessage(
        sessionId: String,
        turnMode: TurnMode = .chat,
        content: String,
        platform: ClientPlatform,
        modelTier: ModelTier? = nil,
        localModelId: String? = nil,
        cloudModelId: String? = nil,
        context: PromptContext? = nil,
        attachments: [ChatAttachment]? = nil,
        clientRequestId: String? = nil
    ) async throws -> String {
        try await sendMessageForResult(
            sessionId: sessionId,
            turnMode: turnMode,
            content: content,
            platform: platform,
            modelTier: modelTier,
            localModelId: localModelId,
            cloudModelId: cloudModelId,
            context: context,
            attachments: attachments,
            clientRequestId: clientRequestId
        ).messageId
    }

    public func sendMessageForResult(
        sessionId: String,
        turnMode: TurnMode = .chat,
        content: String,
        platform: ClientPlatform,
        modelTier: ModelTier? = nil,
        localModelId: String? = nil,
        cloudModelId: String? = nil,
        context: PromptContext? = nil,
        attachments: [ChatAttachment]? = nil,
        clientRequestId: String? = nil
    ) async throws -> SendMessageResult {
        struct Payload: Encodable {
            let turnMode: TurnMode
            let content: String
            let platform: ClientPlatform
            let modelTier: ModelTier?
            let localModelId: String?
            let cloudModelId: String?
            let context: PromptContext?
            let attachments: [ChatAttachment]?
            let clientRequestId: String
        }
        struct Response: Decodable {
            let accepted: Bool
            let messageId: String
            let deduplicated: Bool?
        }
        let requestId = clientRequestId ?? UUID().uuidString
        let payload = Payload(
            turnMode: turnMode,
            content: content,
            platform: platform,
            modelTier: modelTier,
            localModelId: localModelId,
            cloudModelId: cloudModelId,
            context: context,
            attachments: attachments,
            clientRequestId: requestId
        )

        // Retry transient failures with the exact same idempotency key so a
        // request that reached the server before the response was lost cannot
        // create a duplicate turn.
        let maxAttempts = 3
        var attempt = 0
        while true {
            do {
                let response: Response = try await request(
                    "api/mastra/matrix/sessions/\(sessionId)/messages",
                    body: payload,
                    headers: ["Idempotency-Key": requestId]
                )
                return SendMessageResult(
                    messageId: response.messageId,
                    deduplicated: response.deduplicated ?? false
                )
            } catch {
                attempt += 1
                guard attempt < maxAttempts,
                      Self.isRetryableSendError(error) else {
                    throw error
                }
                let delayMs = 150 * (1 << (attempt - 1))
                try await Task.sleep(nanoseconds: UInt64(delayMs) * 1_000_000)
            }
        }
    }

    nonisolated static func isRetryableSendError(_ error: Error) -> Bool {
        if error is CancellationError { return false }
        if let apiError = error as? OmniAPIError {
            return [408, 425, 429, 500, 502, 503, 504].contains(apiError.statusCode)
        }
        if let urlError = error as? URLError {
            return urlError.code != .cancelled && urlError.code != .badURL
        }
        return false
    }

    public func abortSession(sessionId: String, messageId: String? = nil) async throws {
        struct Payload: Encodable { let messageId: String }
        if let messageId {
            // A caller that supplied a target must supply a valid one; blank
            // targets must not fall through to an unconditional session stop.
            let trimmed = messageId.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else {
                throw OmniRequestValidationError(
                    field: "messageId",
                    reason: "must be a non-empty string"
                )
            }
            try await sendJSON(
                "api/mastra/matrix/sessions/\(sessionId)/abort",
                body: Payload(messageId: trimmed)
            )
        } else {
            try await sendEmpty("api/mastra/matrix/sessions/\(sessionId)/abort")
        }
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


    // MARK: - Generic request plumbing

    /// Builds, authorizes, sends and validates an HTTP request, returning the
    /// raw response body. Every endpoint method funnels through this helper so
    /// URL construction, bearer auth and error mapping cannot drift.
    func send(
        path: String,
        method: String = "GET",
        queryItems: [URLQueryItem]? = nil,
        body: Data? = nil,
        headers: [String: String] = [:]
    ) async throws -> Data {
        let url = try makeURL(path: path, queryItems: queryItems)
        var request = URLRequest(url: url)
        request.httpMethod = method
        if let body {
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = body
        }
        for (name, value) in headers {
            request.setValue(value, forHTTPHeaderField: name)
        }
        applyAuth(&request)
        let (data, response) = try await session.data(for: request)
        try validateHTTP(response, data: data)
        return data
    }

    func request<T: Decodable>(
        _ path: String,
        method: String = "GET",
        queryItems: [URLQueryItem]? = nil
    ) async throws -> T {
        let data = try await send(path: path, method: method, queryItems: queryItems)
        return try decoder.decode(T.self, from: data)
    }

    func request<T: Decodable, Body: Encodable>(
        _ path: String,
        method: String = "POST",
        queryItems: [URLQueryItem]? = nil,
        body: Body,
        headers: [String: String] = [:]
    ) async throws -> T {
        let data = try await send(
            path: path,
            method: method,
            queryItems: queryItems,
            body: try encoder.encode(body),
            headers: headers
        )
        return try decoder.decode(T.self, from: data)
    }

    func sendJSON<Body: Encodable>(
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

    func sendEmpty(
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

    func makeURL(path: String, queryItems: [URLQueryItem]? = nil) throws -> URL {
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

    func applyAuth(_ request: inout URLRequest) {
        if let token = config.authToken, !token.isEmpty {
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }
    }

    /// Throws `OmniAPIError` carrying the status code and (when available) the
    /// response body snippet for non-2xx responses, so callers can show the
    /// server's own error details instead of a generic connection error.
    func validateHTTP(_ response: URLResponse, data: Data? = nil) throws {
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
