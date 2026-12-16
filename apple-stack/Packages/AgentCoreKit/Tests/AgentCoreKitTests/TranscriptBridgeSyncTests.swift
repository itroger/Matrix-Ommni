import XCTest
@testable import AgentCoreKit

@MainActor
final class TranscriptBridgeSyncTests: XCTestCase {
    private func emptyStreamingAssistant(id: String = "a1") -> TranscriptEntry {
        TranscriptEntry(
            id: id,
            role: .assistant,
            mode: .chat,
            modelId: "test-model",
            content: "",
            parts: [],
            diffs: [],
            streaming: true,
            error: nil,
            createdAt: "2026-12-09T10:00:00.000Z"
        )
    }

    /// Web parity: a streaming assistant entry with nothing visible yet must
    /// still map to one streaming wire message so the WKWebView renders the
    /// animated logo + "正在思考…" indicator (App.tsx ThinkingDots branch).
    func testStreamingEmptyAssistantEmitsPlaceholderWire() {
        let wires = TranscriptBridgeSync.wires(from: [emptyStreamingAssistant()])
        XCTAssertEqual(wires.count, 1)
        XCTAssertEqual(wires[0].id, "a1")
        XCTAssertEqual(wires[0].role, .assistant)
        XCTAssertEqual(wires[0].streamState, .streaming)
        XCTAssertEqual(wires[0].content, "")
        XCTAssertEqual(wires[0].parts?.count, 0)
    }

    /// Once the placeholder is replaced by a real parts-bearing message with
    /// the same entry id, the incremental sync path upserts it wholesale.
    func testPlaceholderTransitionsToPartsMessageViaUpsert() {
        let sync = TranscriptBridgeSync()
        let bridge = RecordingBridge()
        sync.sync([emptyStreamingAssistant()], bridge: bridge)

        var withParts = emptyStreamingAssistant()
        withParts.parts = [TranscriptPart(kind: .text, partId: "p1", text: "hello")]
        sync.sync([withParts], bridge: bridge)

        XCTAssertEqual(bridge.setMessagesCalls.count, 1)
        XCTAssertEqual(bridge.upserts.count, 1)
        XCTAssertEqual(bridge.upserts.last?.id, "a1")
        XCTAssertEqual(bridge.upserts.last?.parts?.count, 1)
    }

    /// Failed optimistic user sends stay visible with their failure reason and
    /// retry flag so the WebView can offer a true same-message retry.
    func testFailedUserBubbleKeepsFailedStateOnWire() {
        var entry = TranscriptEntry(
            id: "user-failed-1",
            role: .user,
            mode: .chat,
            modelId: nil,
            content: "hello",
            diffs: [],
            streaming: false,
            error: "network down",
            createdAt: "2026-12-09T10:00:00.000Z",
            failed: true
        )
        entry.failed = true
        let wires = TranscriptBridgeSync.wires(from: [entry])
        XCTAssertEqual(wires.count, 1)
        XCTAssertEqual(wires[0].role, .user)
        XCTAssertEqual(wires[0].failed, true)
        XCTAssertEqual(wires[0].error, "network down")
    }

    /// Completed empty turns (interrupted before any delta) produce no wire
    /// messages — no lingering placeholder once streaming ends.
    func testFinishedEmptyAssistantEmitsNothing() {
        var entry = emptyStreamingAssistant()
        entry.streaming = false
        let wires = TranscriptBridgeSync.wires(from: [entry])
        XCTAssertTrue(wires.isEmpty)
    }

    /// Non-streaming persisted turns are unaffected by the placeholder rule.
    func testFinishedTurnWithContentStillMapsParts() {
        var entry = emptyStreamingAssistant()
        entry.streaming = false
        entry.parts = [TranscriptPart(kind: .text, partId: "p1", text: "answer")]
        let wires = TranscriptBridgeSync.wires(from: [entry])
        XCTAssertEqual(wires.count, 1)
        XCTAssertEqual(wires[0].streamState, .done)
        XCTAssertEqual(wires[0].parts?.count, 1)
    }
}

/// Records wire traffic without a WKWebView.
@MainActor
private final class RecordingBridge: TranscriptWireSink {
    var setMessagesCalls: [[ChatMessageWire]] = []
    var upserts: [ChatMessageWire] = []

    func setMessages(_ messages: [ChatMessageWire]) { setMessagesCalls.append(messages) }
    func upsertMessage(_ message: ChatMessageWire) { upserts.append(message) }
}
