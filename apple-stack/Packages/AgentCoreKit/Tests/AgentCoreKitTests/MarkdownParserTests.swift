import XCTest
@testable import AgentCoreKit

@MainActor
final class MarkdownParserTests: XCTestCase {

    // MARK: -  upkeep separation

    func testExtractThinkingClosedBlock() {
        let raw = "\u{3C}think\n推理内容\n</think>\n\n# 标题\n\n正文段落"
        let (thinking, body) = MarkdownASTParser.extractThinking(raw)

        XCTAssertEqual(thinking?.closed, true)
        XCTAssertEqual(thinking?.text, "推理内容")
        XCTAssertEqual(body, "# 标题\n\n正文段落")
    }

    func testExtractThinkingStreamingUnclosedBlock() {
        let raw = "\u{3C}think\n模型还在输出推理过程"
        let (thinking, body) = MarkdownASTParser.extractThinking(raw)

        XCTAssertEqual(thinking?.closed, false)
        XCTAssertEqual(thinking?.text, "模型还在输出推理过程")
        XCTAssertEqual(body, "")
    }

    func testExtractThinkingAbsent() {
        let raw = "普通回答，没有思考过程。"
        let (thinking, body) = MarkdownASTParser.extractThinking(raw)

        XCTAssertNil(thinking)
        XCTAssertEqual(body, raw)
    }

    // MARK: - Unterminated syntax completion

    func testClosesUnterminatedFence() {
        let raw = "代码之前\n```swift\nlet x = 1"
        let completed = MarkdownASTParser.closeUnterminatedSyntaxes(raw)

        XCTAssertEqual(completed, "代码之前\n```swift\nlet x = 1\n```")
    }

    func testLeavesClosedFenceAlone() {
        let raw = "```swift\nlet x = 1\n```"
        XCTAssertEqual(MarkdownASTParser.closeUnterminatedSyntaxes(raw), raw)
    }

    func testClosesUnterminatedInlineCode() {
        let raw = "正文与 `let x = 1 的后半段"
        let completed = MarkdownASTParser.closeUnterminatedSyntaxes(raw)

        XCTAssertEqual(completed, "正文与 `let x = 1 的后半段`")
    }

    // MARK: - Block mapping

    func testParseProducesExpectedBlockSequence() async {
        let raw = """
        ## 标题
        正文含 **加粗** 与 `code`。

        - 第一项
        - 第二项

        ```swift
        let a = 1
        ```

        > 引用

        ---

        | A | B |
        |---|---|
        | 1 | 2 |
        """
        let parser = MarkdownASTParser()
        let result = await parser.parse(raw)

        XCTAssertNil(result.thinking)
        let kinds = result.blocks.map(\.kind)
        XCTAssertTrue(kinds.contains { if case .heading(2, _) = $0 { return true }; return false })
        XCTAssertTrue(kinds.contains { if case .paragraph = $0 { return true }; return false })
        XCTAssertTrue(kinds.contains { if case .list(false, let items) = $0 { return items.count == 2 }; return false })
        XCTAssertTrue(
            kinds.contains {
                if case .codeBlock("swift", let code) = $0 { return code.contains("let a = 1") }
                return false
            }
        )
        XCTAssertTrue(kinds.contains { if case .blockquote = $0 { return true }; return false })
        XCTAssertTrue(kinds.contains { if case .thematicBreak = $0 { return true }; return false })
        XCTAssertTrue(
            kinds.contains {
                if case .table(let columns, let rows, _) = $0 {
                    return columns.count == 2 && rows.count == 1
                }
                return false
            }
        )
    }

    func testParseSeparatesThinkingFromBody() async {
        let raw = "\u{3C}think\n先想一想\n</think>\n\n最终回答"
        let parser = MarkdownASTParser()
        let result = await parser.parse(raw)

        XCTAssertEqual(result.thinking?.closed, true)
        XCTAssertEqual(result.blocks.count, 1)
        if case .paragraph(let attributed) = result.blocks[0].kind {
            XCTAssertEqual(String(attributed.characters), "最终回答")
        } else {
            XCTFail("expected a single paragraph, got \(result.blocks)")
        }
    }

    func testParseStreamingUnclosedFenceStaysASingleCodeBlock() async {
        // Half-written fence mid-stream: the auto-completion must turn this
        // into one code block instead of a paragraph/code flip.
        let raw = "```swift\nstruct Demo {\n    var body"
        let parser = MarkdownASTParser()
        let result = await parser.parse(raw)

        XCTAssertEqual(result.blocks.count, 1)
        if case .codeBlock("swift", let code) = result.blocks[0].kind {
            XCTAssertTrue(code.contains("struct Demo"))
        } else {
            XCTFail("expected a code block, got \(result.blocks)")
        }
    }

    func testBlockIdsAreStableAcrossParses() async {
        let parser = MarkdownASTParser()
        let first = await parser.parse("第一段\n\n第二段")
        let second = await parser.parse("第一段\n\n第二段\n\n第三段")

        XCTAssertEqual(first.blocks.map(\.id), ["block-0-p", "block-1-p"])
        // The pre-existing blocks keep their identity when a new one streams in.
        XCTAssertEqual(Array(second.blocks.map(\.id).prefix(2)), first.blocks.map(\.id))
    }
}
