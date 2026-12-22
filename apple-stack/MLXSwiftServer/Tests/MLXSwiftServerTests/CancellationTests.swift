import Foundation
import XCTest
@testable import MLXSwiftServerCore

final class CancellationTests: XCTestCase {
    func testDisconnectDuringSilentGenerationReleasesGate() async throws {
        let started = expectation(description: "generation started")
        let stopped = expectation(description: "producer cancelled")
        let gate = AsyncGate()
        let server = try HTTPServer(host: "127.0.0.1", port: 0) { request in
            if request.path == "/next" {
                guard await gate.lock() else { return .text("cancelled") }
                await gate.unlock()
                return .text("ready")
            }
            return .stream { writer in
                guard await gate.lock() else { return }
                await writer.writeSSE("role")
                // Match MLX's AsyncStream.onTermination hook without loading weights.
                let (stream, producer) = AsyncStream<String>.makeStream()
                producer.onTermination = { reason in
                    if case .cancelled = reason { stopped.fulfill() }
                }
                started.fulfill()
                for await token in stream { await writer.writeSSE(token) }
                producer.finish()
                await gate.unlock()
            }
        }
        try await server.startListening()
        let port = try XCTUnwrap(server.listeningPort)
        let base = try XCTUnwrap(URL(string: "http://127.0.0.1:\(port)"))
        let session = URLSession(configuration: .ephemeral)
        defer { session.invalidateAndCancel() }
        let client = session.dataTask(with: base) { _, _, _ in }
        client.resume()
        await fulfillment(of: [started], timeout: 5)
        client.cancel()
        await fulfillment(of: [stopped], timeout: 5)
        let next = URLRequest(url: base.appendingPathComponent("next"), timeoutInterval: 5)
        let (data, _) = try await session.data(for: next)
        XCTAssertEqual(String(decoding: data, as: UTF8.self), "ready")
    }

    func testCancelledWaiterDoesNotNeedCurrentRequestToFinish() async {
        let gate = AsyncGate()
        let acquired = await gate.lock()
        XCTAssertTrue(acquired)
        let exited = expectation(description: "waiter removed")
        let waiter = Task {
            let granted = await gate.lock()
            XCTAssertFalse(granted)
            exited.fulfill()
        }
        await Task.yield()
        waiter.cancel()
        await fulfillment(of: [exited], timeout: 2)
        await gate.unlock()
        await waiter.value
    }
}
