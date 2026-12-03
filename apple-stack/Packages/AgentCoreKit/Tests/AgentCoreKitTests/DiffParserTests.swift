import XCTest
@testable import AgentCoreKit

final class DiffParserTests: XCTestCase {
    func testParsesHunksLineNumbersAndCounts() {
        let parsed = ParsedDiff(unifiedDiff: """
        diff --git a/file.txt b/file.txt
        index 111..222 100644
        --- a/file.txt
        +++ b/file.txt
        @@ -1,3 +1,4 @@
         context
        -old line
        +new line
        +extra line
         tail
        """)

        XCTAssertEqual(parsed.additions, 2)
        XCTAssertEqual(parsed.deletions, 1)
        XCTAssertEqual(parsed.hunks.count, 1)
        let lines = parsed.hunks[0].lines
        XCTAssertEqual(lines.map(\.kind), [.context, .deletion, .addition, .addition, .context])
        XCTAssertEqual(lines[0].oldLine, 1)
        XCTAssertEqual(lines[0].newLine, 1)
        XCTAssertNil(lines[1].newLine)
        XCTAssertEqual(lines[2].newLine, 2)
        XCTAssertEqual(lines[4].oldLine, 3)
        XCTAssertEqual(lines[4].newLine, 4)
    }

    func testPairsReplacementsSideBySide() {
        let parsed = ParsedDiff(unifiedDiff: """
        @@ -10,2 +10,3 @@
         keep
        -removed
        +added one
        +added two
        """)

        let pairs = parsed.hunks[0].pairs
        XCTAssertEqual(pairs.count, 3)
        XCTAssertEqual(pairs[0].left?.text, "keep")
        XCTAssertEqual(pairs[0].right?.text, "keep")
        XCTAssertEqual(pairs[1].left?.text, "removed")
        XCTAssertEqual(pairs[1].right?.text, "added one")
        XCTAssertNil(pairs[2].left)
        XCTAssertEqual(pairs[2].right?.text, "added two")
    }

    func testFallsBackToEmptyHunksForPlainText() {
        let parsed = ParsedDiff(unifiedDiff: "not a diff")
        XCTAssertTrue(parsed.hunks.isEmpty)
        XCTAssertEqual(parsed.additions, 0)
        XCTAssertEqual(parsed.deletions, 0)
    }
}
