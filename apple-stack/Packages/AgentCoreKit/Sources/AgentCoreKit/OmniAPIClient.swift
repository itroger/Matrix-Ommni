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
        authToken: nil
    )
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

    public func getSession(sessionId: String) async throws -> (session: OmniSession, messages: [OmniMessage]) {
        struct Response: Decodable {
            let session: OmniSession
            let messages: [OmniMessage]
        }
        let url = config.baseURL.appendingPathComponent("api/v1/sessions/\(sessionId)")
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        applyAuth(&request)
        let (data, response) = try await session.data(for: request)
        try validateHTTP(response)
        let decoded = try decoder.decode(Response.self, from: data)
        return (decoded.session, decoded.messages)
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
        context: PromptContext? = nil
    ) async throws -> String {
        struct Payload: Encodable {
            let content: String
            let platform: ClientPlatform
            let modelTier: ModelTier?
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
            Payload(content: content, platform: platform, modelTier: modelTier, context: context)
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
