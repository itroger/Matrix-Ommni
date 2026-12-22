import Foundation
import XCTest
@testable import AgentCoreKit

private final class AbortRecordingURLProtocol: URLProtocol {
    nonisolated(unsafe) private static var recordedBodies: [Data?] = []
    private static let lock = NSLock()

    static func reset() {
        lock.lock()
        recordedBodies = []
        lock.unlock()
    }

    static func bodies() -> [Data?] {
        lock.lock()
        defer { lock.unlock() }
        return recordedBodies
    }

    private static func bodyData(from request: URLRequest) -> Data? {
        if let body = request.httpBody { return body }
        guard let stream = request.httpBodyStream else { return nil }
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
        let body = Self.bodyData(from: request)
        Self.lock.lock()
        Self.recordedBodies.append(body)
        Self.lock.unlock()
        let response = HTTPURLResponse(
            url: request.url!,
            statusCode: 200,
            httpVersion: nil,
            headerFields: ["Content-Type": "application/json"]
        )!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data("{\"aborted\":true}".utf8))
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}

final class OmniAPIClientAbortTests: XCTestCase {
    private func makeClient() -> OmniAPIClient {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [AbortRecordingURLProtocol.self]
        return OmniAPIClient(
            config: OmniServerConfiguration(baseURL: URL(string: "http://127.0.0.1:8080")!),
            session: URLSession(configuration: configuration)
        )
    }

    func testInvalidTargetDoesNotSendUnconditionalAbort() async {
        AbortRecordingURLProtocol.reset()
        let client = makeClient()
        for invalid in ["", "   ", "\n\t"] {
            do {
                try await client.abortSession(sessionId: "sess-1", messageId: invalid)
                XCTFail("blank messageId must be rejected")
            } catch is OmniRequestValidationError {
                // expected
            } catch {
                XCTFail("unexpected error: \(error)")
            }
        }
        XCTAssertTrue(AbortRecordingURLProtocol.bodies().isEmpty)
    }

    func testValidTargetIsTrimmedAndNilStaysUnconditional() async throws {
        AbortRecordingURLProtocol.reset()
        let client = makeClient()
        try await client.abortSession(sessionId: "sess-1", messageId: " m-1 ")
        try await client.abortSession(sessionId: "sess-1")

        let bodies = AbortRecordingURLProtocol.bodies()
        XCTAssertEqual(bodies.count, 2)
        let conditionalBody = try XCTUnwrap(bodies[0])
        let decoded = try JSONSerialization.jsonObject(with: conditionalBody) as? [String: Any]
        XCTAssertEqual(decoded?["messageId"] as? String, "m-1")
        let unconditionalBody = try XCTUnwrap(bodies[1])
        let unconditional = try JSONSerialization.jsonObject(with: unconditionalBody) as? [String: Any]
        XCTAssertNil(unconditional?["messageId"])
    }
}
