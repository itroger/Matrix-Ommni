import Foundation
import OpenAPIRuntime
import OpenAPIURLSession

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
            baseURL: URL(string: "http://127.0.0.1:8080")!,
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
    /// Generated REST client from `openapi.json` (Swift OpenAPI Generator).
    nonisolated let api: Client

    /// Fixed identifiers used by the server's Matrix memory engine for the
    /// resource-scoped working-memory anchor thread.
    static let matrixAgentId = "matrixChat"
    static let matrixResourceId = "matrix-chat"
    static let workingMemoryThreadId = "matrix-working-memory-anchor"

    public init(config: OmniServerConfiguration, session: URLSession = .shared) {
        self.config = config
        self.session = session
        let transport = URLSessionTransport(
            configuration: .init(
                session: session,
                httpBodyProcessingMode: .buffered
            )
        )
        self.api = Client(
            serverURL: config.baseURL,
            transport: transport,
            middlewares: [OmniHTTPMiddleware(authToken: config.authToken)]
        )
    }

    public nonisolated func sseStream() -> OmniSSEStream {
        OmniSSEStream(config: config, session: session)
    }

    /// Executes a generated OpenAPI operation and restores Matrix's public
    /// error surface (`OmniAPIError` / `URLError` / `CancellationError`)
    /// instead of leaking OpenAPIRuntime's `ClientError` wrapper.
    nonisolated func call<T: Sendable>(
        _ operation: @Sendable () async throws -> T
    ) async throws -> T {
        do {
            return try await operation()
        } catch let error as ClientError {
            throw Self.normalizedError(error)
        }
    }

    private nonisolated static func normalizedError(_ error: ClientError) -> Error {
        if let apiError = error.underlyingError as? OmniAPIError { return apiError }
        if let urlError = error.underlyingError as? URLError { return urlError }
        if error.underlyingError is CancellationError { return CancellationError() }
        return error
    }

    public func getHealth() async throws -> OmniHealthStatus {
        let output = try await call { try await api.getHealth(.init()) }
        return try output.ok.body.json
    }

    public func listSessions(mode: InteractionMode? = nil) async throws -> [Session] {
        let output = try await call { try await api.listSessions(
            .init(query: .init(mode: mode?.rawValue))
        ) }
        return try output.ok.body.json.sessions
    }

    public func getSession(
        sessionId: String
    ) async throws -> (
        session: Session,
        messages: [Message],
        activeStream: ActiveStreamSnapshot?,
        queuedTurns: [QueuedTurnSnapshot]?
    ) {
        let output = try await call { try await api.getSession(
            .init(path: .init(sessionId: sessionId))
        ) }
        let decoded = try output.ok.body.json
        return (decoded.session, decoded.messages, decoded.activeStream, decoded.queuedTurns)
    }

    public func createSession(
        mode: InteractionMode,
        title: String? = nil,
        workspacePath: String? = nil,
        modelTier: ModelTier = .local
    ) async throws -> Session {
        let body = CreateSessionRequest(
            mode: mode,
            title: title,
            workspacePath: workspacePath,
            modelTier: modelTier
        )
        let output = try await call { try await api.createSession(.init(body: .json(body))) }
        return try output.created.body.json.session
    }

    public func renameSession(sessionId: String, title: String) async throws -> Session {
        let output = try await call { try await api.updateSession(
            .init(
                path: .init(sessionId: sessionId),
                body: .json(UpdateSessionRequest(title: title))
            )
        ) }
        return try output.ok.body.json.session
    }

    public func updateSessionWorkspace(sessionId: String, workspacePath: String) async throws -> Session {
        let output = try await call { try await api.updateSession(
            .init(
                path: .init(sessionId: sessionId),
                body: .json(UpdateSessionRequest(workspacePath: workspacePath))
            )
        ) }
        return try output.ok.body.json.session
    }

    public func deleteSession(sessionId: String) async throws {
        _ = try await call { try await api.deleteSession(.init(path: .init(sessionId: sessionId))) }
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
        let requestId = clientRequestId ?? UUID().uuidString
        let payload = SendMessageRequest(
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
                let output = try await call { try await api.sendMessage(
                    .init(
                        path: .init(sessionId: sessionId),
                        headers: .init(idempotencyKey: requestId),
                        body: .json(payload)
                    )
                ) }
                let response: Components.Schemas.SendMessageResponse
                switch output {
                case .ok(let result):
                    response = try result.body.json
                case .accepted(let result):
                    response = try result.body.json
                case .undocumented(let statusCode, _):
                    throw OmniAPIError(statusCode: statusCode)
                }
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
            _ = try await call { try await api.abortSession(
                .init(
                    path: .init(sessionId: sessionId),
                    body: .json(.init(messageId: trimmed))
                )
            ) }
        } else {
            _ = try await call { try await api.abortSession(
                .init(
                    path: .init(sessionId: sessionId),
                    body: .json(.init(messageId: nil))
                )
            ) }
        }
    }

    public func truncateSession(sessionId: String, deleteCount: Int) async throws {
        _ = try await call { try await api.truncateSession(
            .init(
                path: .init(sessionId: sessionId),
                body: .json(TruncateSessionRequest(deleteCount: deleteCount))
            )
        ) }
    }

    public func listWorkspaces(dir: String? = nil) async throws -> WorkspaceListResponse {
        let query = dir.flatMap { $0.isEmpty ? nil : $0 }
        let output = try await call { try await api.listWorkspaces(.init(query: .init(dir: query))) }
        return try output.ok.body.json
    }

    public func listPendingApprovals() async throws -> [ApprovalRequest] {
        let output = try await call { try await api.listPendingApprovals(.init()) }
        return try output.ok.body.json.approvals
    }

    public func submitApproval(
        approvalId: String,
        decision: ApprovalDecision,
        platform: ClientPlatform,
        reason: String? = nil
    ) async throws -> ApprovalRequest {
        let body = ApprovalDecisionRequest(
            decision: decision,
            platform: platform,
            reason: reason
        )
        let output = try await call { try await api.submitApproval(
            .init(
                path: .init(approvalId: approvalId),
                body: .json(body)
            )
        ) }
        return try output.ok.body.json.approval
    }
}
