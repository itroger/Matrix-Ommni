import XCTest
@testable import AgentCoreKit

@MainActor
final class OmniSessionStoreQueueTests: XCTestCase {
    private let sessionId = "11111111-1111-4111-8111-111111111111"

    private func makeStore() -> OmniSessionStore {
        let config = OmniServerConfiguration(
            baseURL: URL(string: "http://127.0.0.1:1")!,
            authToken: nil
        )
        let store = OmniSessionStore(configuration: config, platform: .macos)
        store.adoptSession(
            Session(
                id: sessionId,
                mode: .chat,
                title: "queue",
                modelTier: .local,
                createdAt: "2026-12-04T00:00:00.000Z",
                updatedAt: "2026-12-04T00:00:00.000Z"
            )
        )
        return store
    }

    private func turnQueued(_ messageId: String, content: String, position: Int) -> OmniSSEEvent {
        .turnQueued(sessionId: sessionId, messageId: messageId, content: content, platform: "macos", position: position)
    }

    private func messageCompleted(_ messageId: String) -> OmniSSEEvent {
        .messageCompleted(
            sessionId: sessionId,
            messageId: messageId,
            content: "done",
            engine: .mastra,
            modelId: nil,
            usage: nil,
            reasoning: nil,
            parts: nil,
            finish: "stop",
            errorMessage: nil,
            interrupted: nil
        )
    }

    func testQueuedTurnKeepsIsRunningAcrossMessageCompleted() {
        let store = makeStore()
        store.handle(.messageStarted(sessionId: sessionId, messageId: "assistant-1", engine: .mastra, modelId: nil))
        store.handle(turnQueued("assistant-2", content: "second question", position: 1))

        XCTAssertTrue(store.isRunning)
        XCTAssertEqual(store.pendingTurns, 1)

        store.handle(messageCompleted("assistant-1"))
        XCTAssertTrue(store.isRunning, "queued turns must keep the session running")
    }

    func testTurnQueuedAppendsSinglePendingUserBubble() {
        let store = makeStore()
        store.handle(turnQueued("assistant-2", content: "queued question", position: 1))
        // A replayed/duplicated turn.queued must not duplicate the bubble.
        store.handle(turnQueued("assistant-2", content: "queued question", position: 1))

        XCTAssertEqual(store.transcript.count, 1)
        XCTAssertEqual(store.transcript[0].id, "queued-assistant-2")
        XCTAssertEqual(store.transcript[0].role, .user)
        XCTAssertEqual(store.transcript[0].content, "queued question")
        XCTAssertTrue(store.transcript[0].pending)
        XCTAssertEqual(store.transcript[0].turnMessageId, "assistant-2")
    }

    func testTurnStartedClearsPendingAndSetsRemaining() {
        let store = makeStore()
        store.handle(turnQueued("assistant-2", content: "first", position: 1))
        store.handle(turnQueued("assistant-3", content: "second", position: 2))
        XCTAssertEqual(store.pendingTurns, 2)

        store.handle(.turnStarted(sessionId: sessionId, messageId: "assistant-2", remaining: 1))
        XCTAssertEqual(store.pendingTurns, 1)
        XCTAssertTrue(store.isRunning)
        XCTAssertFalse(store.transcript[0].pending, "the started turn's user message is persisted now")
        XCTAssertTrue(store.transcript[1].pending)
    }

    func testMessageStartedUnpendTaggedOptimisticBubble() {
        let store = makeStore()
        store.handle(turnQueued("assistant-2", content: "first", position: 1))

        store.handle(.messageStarted(sessionId: sessionId, messageId: "assistant-2", engine: .mastra, modelId: nil))
        XCTAssertFalse(store.transcript[0].pending)
    }

    func testTurnQueueClearedRemovesTrailingPendingBubblesOnly() {
        let store = makeStore()
        store.handle(turnQueued("assistant-2", content: "first", position: 1))
        store.handle(turnQueued("assistant-3", content: "second", position: 2))
        // The first queued turn started (persisted), the second was dropped.
        store.handle(.turnStarted(sessionId: sessionId, messageId: "assistant-2", remaining: 1))
        store.handle(.turnQueueCleared(sessionId: sessionId, droppedCount: 1))

        XCTAssertEqual(store.pendingTurns, 0)
        XCTAssertEqual(store.transcript.count, 1)
        XCTAssertEqual(store.transcript[0].id, "queued-assistant-2")
        XCTAssertFalse(store.transcript[0].pending, "started turns must survive the queue clear")
    }

    func testTurnQueueClearedDropsAllQueuedBubbles() {
        let store = makeStore()
        store.handle(turnQueued("assistant-2", content: "first", position: 1))
        store.handle(turnQueued("assistant-3", content: "second", position: 2))

        store.handle(.turnQueueCleared(sessionId: sessionId, droppedCount: 2))
        XCTAssertEqual(store.pendingTurns, 0)
        XCTAssertTrue(store.transcript.isEmpty)
    }

    func testTurnQueueCancelledRemovesOnlyTargetedPendingBubble() {
        let store = makeStore()
        store.handle(turnQueued("assistant-2", content: "first", position: 1))
        store.handle(turnQueued("assistant-3", content: "second", position: 2))
        store.handle(turnQueued("assistant-4", content: "third", position: 3))
        XCTAssertEqual(store.pendingTurns, 3)

        store.handle(.turnQueueCancelled(sessionId: sessionId, messageId: "assistant-3", remaining: 2))

        XCTAssertEqual(store.pendingTurns, 2)
        XCTAssertEqual(store.transcript.map(\.turnMessageId), ["assistant-2", "assistant-4"])
        XCTAssertTrue(store.transcript.allSatisfy(\.pending))
    }

    func testMessageCompletedClearsIsRunningWhenQueueIsEmpty() {
        let store = makeStore()
        store.handle(.messageStarted(sessionId: sessionId, messageId: "assistant-1", engine: .mastra, modelId: nil))
        store.handle(messageCompleted("assistant-1"))
        XCTAssertFalse(store.isRunning)
        XCTAssertEqual(store.pendingTurns, 0)
    }

    func testQueueEventsForOtherSessionsAreIgnored() {
        let store = makeStore()
        store.handle(.turnQueued(sessionId: "other", messageId: "assistant-2", content: "x", platform: "macos", position: 1))
        XCTAssertTrue(store.transcript.isEmpty)
        XCTAssertEqual(store.pendingTurns, 0)
    }
}
