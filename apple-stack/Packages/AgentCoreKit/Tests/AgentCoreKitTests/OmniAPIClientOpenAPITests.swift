import Foundation
import XCTest
@testable import AgentCoreKit

private final class OpenAPIRecordingURLProtocol: URLProtocol {
    struct ResponseStub: Sendable {
        let statusCode: Int
        let contentType: String
        let body: Data
    }

    struct RequestSnapshot: Sendable {
        let method: String?
        let url: String?
        let authorization: String?
        let idempotencyKey: String?
    }

    nonisolated(unsafe) private static var stub = ResponseStub(
        statusCode: 200,
        contentType: "application/json",
        body: Data("{}".utf8)
    )
    nonisolated(unsafe) private static var snapshots: [RequestSnapshot] = []
    private static let lock = NSLock()

    static func configure(_ stub: ResponseStub) {
        lock.lock()
        self.stub = stub
        snapshots = []
        lock.unlock()
    }

    static func recorded() -> [RequestSnapshot] {
        lock.lock()
        defer { lock.unlock() }
        return snapshots
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let snapshot = RequestSnapshot(
            method: request.httpMethod,
            url: request.url?.absoluteString,
            authorization: request.value(forHTTPHeaderField: "Authorization"),
            idempotencyKey: request.value(forHTTPHeaderField: "Idempotency-Key")
        )
        let stub: ResponseStub
        Self.lock.lock()
        Self.snapshots.append(snapshot)
        stub = Self.stub
        Self.lock.unlock()

        let response = HTTPURLResponse(
            url: request.url!,
            statusCode: stub.statusCode,
            httpVersion: nil,
            headerFields: ["Content-Type": stub.contentType]
        )!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: stub.body)
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}

final class OmniAPIClientOpenAPITests: XCTestCase {
    private func makeClient() -> OmniAPIClient {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [OpenAPIRecordingURLProtocol.self]
        return OmniAPIClient(
            config: OmniServerConfiguration(
                baseURL: URL(string: "http://127.0.0.1:3000")!,
                authToken: "test-token"
            ),
            session: URLSession(configuration: configuration)
        )
    }

    func testDeleteRagDocumentEncodesPathIDOnceAndSendsBearerAuth() async throws {
        OpenAPIRecordingURLProtocol.configure(
            .init(
                statusCode: 200,
                contentType: "application/json",
                body: Data("{\"deleted\":true,\"id\":\"dir/doc%1\"}".utf8)
            )
        )
        let client = makeClient()
        try await client.deleteRagDocument(id: "dir/doc%1")

        let requests = OpenAPIRecordingURLProtocol.recorded()
        XCTAssertEqual(requests.count, 1)
        let request = try XCTUnwrap(requests.first)
        XCTAssertEqual(request.method, "DELETE")
        XCTAssertEqual(request.authorization, "Bearer test-token")
        XCTAssertEqual(
            request.url,
            "http://127.0.0.1:3000/api/mastra/matrix/rag/documents/dir%2Fdoc%251"
        )
    }

    func testNon2xxResponseMapsToOmniAPIErrorWithBodySnippet() async {
        OpenAPIRecordingURLProtocol.configure(
            .init(
                statusCode: 401,
                contentType: "application/json",
                body: Data("{\"error\":\"unauthorized\"}".utf8)
            )
        )
        let client = makeClient()
        do {
            _ = try await client.getHealth()
            XCTFail("expected OmniAPIError")
        } catch let error as OmniAPIError {
            XCTAssertEqual(error.statusCode, 401)
            XCTAssertEqual(error.body, "{\"error\":\"unauthorized\"}")
        } catch {
            XCTFail("unexpected error: \(error)")
        }
    }

    func testSendMessageUsesGeneratedHeaderAndBodyContract() async throws {
        OpenAPIRecordingURLProtocol.configure(
            .init(
                statusCode: 202,
                contentType: "application/json",
                body: Data("{\"accepted\":true,\"messageId\":\"msg-42\",\"deduplicated\":true}".utf8)
            )
        )
        let client = makeClient()
        let result = try await client.sendMessageForResult(
            sessionId: "sess-1",
            content: "hello",
            platform: .macos,
            clientRequestId: "req-123"
        )

        XCTAssertEqual(result.messageId, "msg-42")
        XCTAssertTrue(result.deduplicated)
        let request = try XCTUnwrap(OpenAPIRecordingURLProtocol.recorded().first)
        XCTAssertEqual(request.method, "POST")
        XCTAssertEqual(request.idempotencyKey, "req-123")
        XCTAssertEqual(
            request.url,
            "http://127.0.0.1:3000/api/mastra/matrix/sessions/sess-1/messages"
        )
    }
}
