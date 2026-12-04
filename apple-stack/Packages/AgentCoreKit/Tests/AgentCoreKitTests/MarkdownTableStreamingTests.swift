import XCTest
@testable import AgentCoreKit

/// Tables must survive every streaming stage: cmark needs a *data row* to form
/// a table, so a stream that just emitted header + delimiter (or a half
/// delimiter) would otherwise vanish or degrade into raw `|…|` prose.
@MainActor
final class MarkdownTableStreamingTests: XCTestCase {

    func testHeaderAndCompleteDelimiterFormATableMidStream() async {
        let raw = "| 模块 | 技术 | 状态 |\n|---|---|---|"
        let parser = MarkdownASTParser()
        let result = await parser.parse(raw)

        // Before the first data row arrives, the table must already exist
        // (completed with one empty data row) instead of disappearing.
        guard case .table(let columns, let rows, _)? = result.blocks.first?.kind else {
            return XCTFail("expected a table, got \(result.blocks)")
        }
        XCTAssertEqual(columns.count, 3)
        XCTAssertEqual(rows.count, 1)
        XCTAssertEqual(rows[0].map { String($0.characters) }, ["", "", ""])
    }

    func testHalfWrittenDelimiterFormsATableMidStream() async {
        let raw = "| 模块 | 技术 | 状态 |\n|---"
        let parser = MarkdownASTParser()
        let result = await parser.parse(raw)

        guard case .table(let columns, _, _)? = result.blocks.first?.kind else {
            return XCTFail("half delimiter should complete into a table, got \(result.blocks)")
        }
        XCTAssertEqual(columns.count, 3)
    }

    func testCompletedTableIsUnchangedByTheCompletionPass() async {
        let raw = "| 模块 | 技术 |\n|---|---|\n| 解析 | swift-markdown |"
        let completed = MarkdownASTParser.closeUnterminatedTable(raw)
        XCTAssertEqual(completed, raw)
    }

    func testCloseUnterminatedTableIgnoresNonTableTrailingLines() {
        let raw = "普通正文最后一段\n没有管道符"
        XCTAssertEqual(MarkdownASTParser.closeUnterminatedTable(raw), raw)
    }

    func testColumnAlignmentsArePreserved() async {
        let raw = """
        | 左 | 中 | 右 |
        |:--- |:---:| ---:|
        | a | b | c |
        """
        let parser = MarkdownASTParser()
        let result = await parser.parse(raw)

        guard case .table(_, _, let alignments)? = result.blocks.first?.kind else {
            return XCTFail("expected a table, got \(result.blocks)")
        }
        XCTAssertEqual(alignments.count, 3)
        XCTAssertEqual(alignments[0], TableAlignment.left)
        XCTAssertEqual(alignments[1], TableAlignment.center)
        XCTAssertEqual(alignments[2], TableAlignment.right)
    }

    func testStreamedHalfRowKeepsEarlierRowsIntact() async {
        let raw = "| A | B |\n|---|---|\n| 1 | 2 |\n| 3 | S"
        let parser = MarkdownASTParser()
        let result = await parser.parse(raw)

        guard case .table(_, let rows, _)? = result.blocks.first?.kind else {
            return XCTFail("expected a table, got \(result.blocks)")
        }
        XCTAssertEqual(rows.count, 2)
        XCTAssertEqual(rows[1].map { String($0.characters) }, ["3", "S"])
    }
}
