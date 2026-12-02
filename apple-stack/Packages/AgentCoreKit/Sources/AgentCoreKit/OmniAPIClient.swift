import Foundation

public struct OmniServerConfiguration: Sendable {
    public let baseURL: URL
    public let authToken: String?

    public init(baseURL: URL, authToken: String? = nil) {
        self.baseURL = baseURL
        self.authToken = authToken
    }
}

public actor OmniAPIClient {
    private let config: OmniServerConfiguration
    private let session: URLSession
    private let decoder: JSONDecoder

    public init(config: OmniServerConfiguration, session: URLSession = .shared) {
        self.config = config
        self.session = session
        self.decoder = JSONDecoder()
    }

    public func listSessions() async throws -> [OmniSession] {
        struct Response: Decodable {
            let sessions: [OmniSession]
        }
        let url = config.baseURL.appendingPathComponent("api/v1/sessions")
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        applyAuth(&request)

        let (data, response) = try await session.data(for: request)
        try validateHTTP(response)
        return try decoder.decode(Response.self, from: data).sessions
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
        struct Response: Decodable {
            let approval: ApprovalRequest
        }

        let url = config.baseURL.appendingPathComponent("api/v1/approvals/\(approvalId)/decision")
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        applyAuth(&request)
        request.httpBody = try JSONEncoder().encode(Payload(decision: decision, platform: platform, reason: reason))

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
