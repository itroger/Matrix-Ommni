import XCTest
@testable import AgentCoreKit

final class TranscriptGroupingTests: XCTestCase {
    private func reasoning(_ id: String, _ text: String) -> TranscriptPart {
        TranscriptPart(kind: .reasoning, partId: id, text: text)
    }

    private func tool(
        _ id: String,
        status: ToolPartStatus,
        completedAt: String? = nil
    ) -> TranscriptPart {
        TranscriptPart(
            kind: .tool,
            partId: id,
            callId: id,
            toolName: "read",
            args: [:],
            status: status,
            startedAt: "2026-12-04T10:00:00.000Z",
            completedAt: completedAt
        )
    }

    private func text(_ id: String, _ value: String) -> TranscriptPart {
        TranscriptPart(kind: .text, partId: id, text: value)
    }

    func testFoldsReasoningAndToolsButKeepsTextVisible() {
        let groups = TranscriptGrouping.groups([
            reasoning("r1", "inspect"),
            tool("t1", status: .success),
            text("x1", "final answer"),
        ])

        XCTAssertEqual(groups.count, 2)
        guard case .activity(let id, let parts) = groups[0] else {
            return XCTFail("first group should be activity")
        }
        XCTAssertEqual(id, "r1")
        XCTAssertEqual(parts.count, 2)
        guard case .text(let part) = groups[1] else {
            return XCTFail("second group should be text")
        }
        XCTAssertEqual(part.text, "final answer")
    }

    func testKeepsTextBeforeToolsOutsideTheFold() {
        let groups = TranscriptGrouping.groups([
            text("x1", "plan"),
            tool("t1", status: .success),
            text("x2", "done"),
        ])

        XCTAssertEqual(groups.count, 3)
        guard case .text = groups[0], case .activity = groups[1], case .text = groups[2] else {
            return XCTFail("expected text → activity → text")
        }
    }

    func testMergesAdjacentReasoningAndSplitsActivityOnText() {
        let groups = TranscriptGrouping.groups([
            reasoning("r1", "first"),
            reasoning("r2", "second"),
            tool("t1", status: .success),
            text("x1", "answer"),
            tool("t2", status: .success),
        ])

        XCTAssertEqual(groups.count, 3)
        guard case .activity(_, let firstParts) = groups[0] else {
            return XCTFail("first group should be activity")
        }
        XCTAssertEqual(firstParts.count, 2)
        XCTAssertEqual(firstParts[0].text, "first\n\nsecond")
        guard case .text = groups[1], case .activity = groups[2] else {
            return XCTFail("expected activity → text → activity")
        }
    }

    func testSummaryReportsCountsStatusAndDuration() {
        let summary = TranscriptGrouping.summarize([
            reasoning("r1", "plan"),
            tool("t1", status: .success, completedAt: "2026-12-04T10:00:01.000Z"),
            tool("t2", status: .error, completedAt: "2026-12-04T10:00:03.500Z"),
        ])

        XCTAssertEqual(summary.toolCount, 2)
        XCTAssertEqual(summary.reasoningCount, 1)
        XCTAssertTrue(summary.hasError)
        XCTAssertFalse(summary.running)
        let expectedStart = ISO8601DateFormatter().date(from: "2026-12-04T10:00:00Z")!
            .timeIntervalSince1970
        let expectedCompleted = ISO8601DateFormatter().date(from: "2026-12-04T10:00:03Z")!
            .timeIntervalSince1970
        XCTAssertEqual(summary.startedAt?.timeIntervalSince1970 ?? 0, expectedStart, accuracy: 0.001)
        XCTAssertEqual(
            summary.completedAt?.timeIntervalSince1970 ?? 0,
            expectedCompleted + 0.5,
            accuracy: 0.001
        )
    }
}
