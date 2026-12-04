import XCTest
@testable import AgentCoreKit

final class QuestionAnswersTests: XCTestCase {
    func testExtractsAnswersFromOpenCodeSummaryText() {
        let result = JSONValue.string(
            "User has answered your questions: " +
            "\"这个页面主要是为了什么？\"=\"补齐现有产品功能\", " +
            "\"视觉风格走哪个方向？\"=\"B1 延续现有双主题\", " +
            "\"你想设计哪一类页面？（可多选）\"=\"A1 观测仪表盘、A4 记忆中心\". " +
            "You can now continue with the user's answers in mind."
        )
        let atoms = QuestionAnswers.atoms(from: result)

        XCTAssertTrue(atoms.contains("补齐现有产品功能"))
        XCTAssertTrue(atoms.contains("B1 延续现有双主题"))
        // Multi-select answers joined with a Chinese enumeration comma match
        // each individual option label.
        XCTAssertTrue(atoms.contains("A1 观测仪表盘"))
        XCTAssertTrue(atoms.contains("A4 记忆中心"))
        // Question text embedded in the pairs must not be mistaken for an answer.
        XCTAssertFalse(atoms.contains("视觉风格走哪个方向？"))
    }

    func testSplitsSeparatorSeparatedAnswersAndTrimsWhitespace() {
        let atoms = QuestionAnswers.atoms(from: .string("Option A, Option B\nOption C"))
        XCTAssertTrue(atoms.contains("Option A"))
        XCTAssertTrue(atoms.contains("Option B"))
        XCTAssertTrue(atoms.contains("Option C"))
    }

    func testParsesJsonArraysAndAnswerMaps() {
        let fromArray = QuestionAnswers.atoms(from: .string("[\"Yes\", \"No\"]"))
        XCTAssertTrue(fromArray.contains("Yes"))
        XCTAssertTrue(fromArray.contains("No"))

        let fromObject = QuestionAnswers.atoms(
            from: .object([
                "answers": .object([
                    "q1": .string("Use MLX"),
                    "q2": .array([.string("Fast"), .string("Cheap")]),
                ]),
            ])
        )
        XCTAssertTrue(fromObject.contains("Use MLX"))
        XCTAssertTrue(fromObject.contains("Fast"))
        XCTAssertTrue(fromObject.contains("Cheap"))
    }

    func testDoesNotTreatSubstringAsSelectedOption() {
        let atoms = QuestionAnswers.atoms(from: .string("I said yes earlier but now choose No"))
        XCTAssertFalse(atoms.contains("Yes"))
        XCTAssertFalse(atoms.contains("No"))
        XCTAssertTrue(atoms.contains("I said yes earlier but now choose No"))
    }

    func testHandlesEmptyAndNonStringValues() {
        XCTAssertEqual(QuestionAnswers.atoms(from: nil).count, 0)
        XCTAssertEqual(QuestionAnswers.atoms(from: .string("")).count, 0)
        XCTAssertTrue(QuestionAnswers.atoms(from: .bool(true)).contains("true"))
        XCTAssertTrue(QuestionAnswers.atoms(from: .number(42)).contains("42"))
    }

    func testCollapsedSummaryJoinsChosenLabels() {
        let summary = QuestionAnswers.collapsedSummary(
            questions: [
                QuestionItem(
                    header: nil,
                    question: "Q1",
                    options: [
                        QuestionOption(label: "补齐现有产品功能", description: nil),
                        QuestionOption(label: "作品集", description: nil),
                    ],
                    multiple: false
                ),
                QuestionItem(
                    header: nil,
                    question: "Q2",
                    options: [QuestionOption(label: "A1 观测仪表盘", description: nil)],
                    multiple: false
                ),
            ],
            atoms: ["补齐现有产品功能", "A1 观测仪表盘"]
        )
        XCTAssertEqual(summary, "已选：补齐现有产品功能、A1 观测仪表盘")
    }
}

final class QuestionToolPayloadTests: XCTestCase {
    func testParsesQuestionArrayWithOptionsAndMultiple() {
        let args: [String: JSONValue] = [
            "questions": .array([
                .object([
                    "header": .string("设计目标"),
                    "question": .string("这个页面主要是为了什么？"),
                    "options": .array([
                        .object([
                            "label": .string("补齐现有产品功能"),
                            "description": .string("和现有 Workbench 一体"),
                        ]),
                        .string("作品集"),
                    ]),
                ]),
                .object([
                    "question": .string("想设计哪一类页面？"),
                    "multiple": .bool(true),
                    "options": .array([.string("A1"), .string("A2")]),
                ]),
            ]),
        ]
        let items = QuestionToolPayload.questions(from: args)

        XCTAssertEqual(items.count, 2)
        XCTAssertEqual(items[0].header, "设计目标")
        XCTAssertEqual(items[0].options.count, 2)
        XCTAssertEqual(items[0].options[0].label, "补齐现有产品功能")
        XCTAssertEqual(items[0].options[0].description, "和现有 Workbench 一体")
        XCTAssertEqual(items[0].options[1].label, "作品集")
        XCTAssertTrue(items[1].multiple)
        XCTAssertFalse(items[0].multiple)
    }

    func testParsesSingleQuestionObject() {
        let args: [String: JSONValue] = [
            "question": .string("继续吗？"),
            "options": .array([.string("继续"), .string("停止")]),
        ]
        let items = QuestionToolPayload.questions(from: args)
        XCTAssertEqual(items.count, 1)
        XCTAssertEqual(items[0].question, "继续吗？")
        XCTAssertEqual(items[0].options.map(\.label), ["继续", "停止"])
    }

    func testSkipsEmptyQuestionsAndReturnsEmptyWithoutArgs() {
        XCTAssertEqual(QuestionToolPayload.questions(from: nil).count, 0)
        XCTAssertEqual(
            QuestionToolPayload.questions(from: ["questions": .array([.object([:])])]).count,
            0
        )
    }

    func testQuestionToolDetection() {
        XCTAssertTrue(QuestionToolPayload.isQuestionTool("question"))
        XCTAssertTrue(QuestionToolPayload.isQuestionTool("Ask_User"))
        XCTAssertFalse(QuestionToolPayload.isQuestionTool("bash"))
        XCTAssertFalse(QuestionToolPayload.isQuestionTool(nil))
    }
}
