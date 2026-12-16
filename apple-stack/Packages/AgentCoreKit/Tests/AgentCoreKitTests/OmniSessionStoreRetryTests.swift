import Foundation
import XCTest
@testable import AgentCoreKit

private final class RetryRecordingURLProtocol: URLProtocol {
    struct Recorded {
        let body: [String: Any]
        let idempotencyKey: String?

        var clientRequestId: String? { body["clientRequestId"] as? String }
    }

    nonisolated(unsafe) private static var recorded: [Recorded] = []
    private static let lock = NSLock()

    static func reset() {
        lock.lock()
        recorded = []
        lock.unlock()
    }

    static func records() -> [Recorded] {
        lock.lock()
        defer { lock.unlock() }
        return recorded
    }

    private static func bodyData(from request: URLRequest) -> Data {
        if let body = request.httpBody { return body }
        guard let stream = request.httpBodyStream else { return Data() }
        stream.open()
        defer { stream.close() }
        var data = Data()
        var buffer = [UInt8](repeating: 0, count: 1024)
        while stream.hasBytesAvailable {
            let count = stream.read(&buffer, maxLength: buffer.count)
            if count <= 0 { break }
            data.append(buffer, count: count)
        }
        return data
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let data = Self.bodyData(from: request)
        let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
        let key = request.value(forHTTPHeaderField: "Idempotency-Key")
        Self.lock.lock()
        Self.recorded.append(Recorded(body: json, idempotencyKey: key))
        let attempt = Self.recorded.count
        Self.lock.unlock()

        if attempt == 1 {
            let response = HTTPURLResponse(
                url: request.url!,
                statusCode: 400,
                httpVersion: nil,
                headerFields: ["Content-Type": "application/json"]
            )!
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: Data("{\"error\":\"rejected\"}".utf8))
            client?.urlProtocolDidFinishLoading(self)
            return
        }

        let response = HTTPURLResponse(
            url: request.url!,
            statusCode: 200,
            httpVersion: nil,
            headerFields: ["Content-Type": "application/json"]
        )!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data("{\"accepted\":true,\"messageId\":\"msg-1\"}".utf8))
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}

@MainActor
final class OmniSessionStoreRetryTests: XCTestCase {
    func testRetrySameFailedMessageReusesOriginalClientRequestId() async throws {
        RetryRecordingURLProtocol.reset()
        let config = OmniServerConfiguration(
            baseURL: URL(string: "http://127.0.0.1:1")!,
            authToken: nil
        )
        let store = OmniSessionStore(configuration: config, platform: .macos)
        let sessionId = "11111111-1111-4111-8111-111111111111"
        store.adoptSession(
            Session(
                id: sessionId,
                mode: .chat,
                title: "retry",
                modelTier: .local,
                createdAt: "2026-12-04T00:00:00.000Z",
                updatedAt: "2026-12-04T00:00:00.000Z"
            )
        )

        let urlConfig = URLSessionConfiguration.ephemeral
        urlConfig.protocolClasses = [RetryRecordingURLProtocol.self]
        store.client = OmniAPIClient(
            config: config,
            session: URLSession(configuration: urlConfig)
        )

        await store.sendPrompt("hello")
        XCTAssertEqual(store.transcript.count, 1)
        XCTAssertTrue(store.transcript[0].failed)
        XCTAssertEqual(store.transcript[0].role, .user)
        let failedId = store.transcript[0].id
        let first = try XCTUnwrap(RetryRecordingURLProtocol.records().first)
        let firstClientRequestId = try XCTUnwrap(first.body["clientRequestId"] as? String)
        XCTAssertEqual(first.idempotencyKey, firstClientRequestId)

        await store.retryFailedMessage(at: 0)

        let records = RetryRecordingURLProtocol.records()
        XCTAssertEqual(records.count, 2)
        let second = try XCTUnwrap(records.last)
        XCTAssertEqual(second.body["clientRequestId"] as? String, firstClientRequestId)
        XCTAssertEqual(second.idempotencyKey, firstClientRequestId)
        XCTAssertEqual(store.transcript.count, 1)
        XCTAssertEqual(store.transcript[0].id, failedId)
        XCTAssertFalse(store.transcript[0].failed)
        XCTAssertEqual(store.transcript[0].turnMessageId, "msg-1")
    }

    func testRetryReplaysCompleteFailedRequestSnapshot() async throws {
        RetryRecordingURLProtocol.reset()
        let config = OmniServerConfiguration(
            baseURL: URL(string: "http://127.0.0.1:1")!,
            authToken: nil
        )
        let store = OmniSessionStore(configuration: config, platform: .macos)
        let sessionId = "11111111-1111-4111-8111-111111111111"
        store.adoptSession(
            Session(
                id: sessionId,
                mode: .chat,
                title: "retry snapshot",
                modelTier: .local,
                createdAt: "2026-12-04T00:00:00.000Z",
                updatedAt: "2026-12-04T00:00:00.000Z"
            )
        )
        store.mode = .chat
        store.turnMode = .chat
        store.modelTierByMode[.chat] = .local
        store.localModelByMode[.chat] = "model-a"

        let urlConfig = URLSessionConfiguration.ephemeral
        urlConfig.protocolClasses = [RetryRecordingURLProtocol.self]
        store.client = OmniAPIClient(
            config: config,
            session: URLSession(configuration: urlConfig)
        )

        let context = PromptContext(
            activeApp: "Notes",
            selectedText: "quoted",
            activeFilePath: "/tmp/a.txt",
            cursorLine: 7
        )
        let attachments = [
            ChatAttachment(name: "a.png", mime: "image/png", data: "YWJj", size: 3)
        ]
        await store.sendPrompt("hello", context: context, attachments: attachments)
        XCTAssertEqual(store.transcript.count, 1)
        XCTAssertTrue(store.transcript[0].failed)
        XCTAssertEqual(store.transcript[0].failedRequest?.context, context)
        XCTAssertEqual(store.transcript[0].failedRequest?.attachments, attachments)
        XCTAssertEqual(store.transcript[0].failedRequest?.localModelId, "model-a")
        XCTAssertEqual(store.transcript[0].failedRequest?.turnMode, .chat)

        // Change every live composer control before retrying: the retry must
        // still replay the original snapshot, not the new selection.
        store.mode = .code
        store.turnMode = .code
        store.modelTierByMode[.code] = .cloudFast
        store.modelTierByMode[.chat] = .cloudFast

        await store.retryFailedMessage(at: 0)

        let records = RetryRecordingURLProtocol.records()
        XCTAssertEqual(records.count, 2)
        let first = try XCTUnwrap(records.first)
        let second = try XCTUnwrap(records.last)
        let firstBody = first.body
        let secondBody = second.body
        XCTAssertEqual(first.clientRequestId, second.clientRequestId)
        XCTAssertEqual(second.idempotencyKey, first.idempotencyKey)
        for key in [
            "turnMode", "content", "platform", "modelTier",
            "localModelId", "context", "attachments",
        ] {
            XCTAssertEqual(
                secondBody[key] as? NSObject,
                firstBody[key] as? NSObject,
                "retry must preserve \(key)"
            )
        }
        for key in ["content", "platform", "localModelId"] {
            XCTAssertEqual(secondBody[key] as? String, firstBody[key] as? String)
        }
        XCTAssertEqual(secondBody["turnMode"] as? String, "chat")
        XCTAssertEqual(secondBody["modelTier"] as? String, "local")
        XCTAssertEqual(secondBody["localModelId"] as? String, "model-a")
        let secondContext = try XCTUnwrap(secondBody["context"] as? [String: Any])
        XCTAssertEqual(secondContext["activeApp"] as? String, "Notes")
        XCTAssertEqual(secondContext["selectedText"] as? String, "quoted")
        XCTAssertEqual(secondContext["activeFilePath"] as? String, "/tmp/a.txt")
        XCTAssertEqual(secondContext["cursorLine"] as? Int, 7)
        let secondAttachments = try XCTUnwrap(secondBody["attachments"] as? [[String: Any]])
        XCTAssertEqual(secondAttachments.count, 1)
        XCTAssertEqual(secondAttachments[0]["name"] as? String, "a.png")
        XCTAssertEqual(secondAttachments[0]["data"] as? String, "YWJj")
        XCTAssertFalse(store.transcript[0].failed)
        XCTAssertNil(store.transcript[0].failedRequest)
    }
}
