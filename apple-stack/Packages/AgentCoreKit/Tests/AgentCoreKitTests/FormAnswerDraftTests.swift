import XCTest
@testable import AgentCoreKit

final class FormAnswerDraftTests: XCTestCase {
    private func sampleForm() -> FormRequest {
        FormRequest(
            id: "form-1",
            sessionId: "session-1",
            title: "Question",
            fields: [
                FormField(key: "name", type: "text", title: "Name", required: true),
                FormField(key: "count", type: "integer", title: "Count", required: true),
                FormField(key: "agree", type: "boolean", title: "Agree"),
                FormField(key: "choices", type: "multiselect", title: "Choices"),
                FormField(
                    key: "hidden",
                    type: "text",
                    title: "Hidden",
                    hidden: true
                ),
                FormField(
                    key: "external",
                    type: "external",
                    title: "External",
                    url: "https://example.com"
                ),
            ]
        )
    }

    func testInitialValuesAndVisibleFields() {
        let form = sampleForm()
        let draft = FormAnswerDraft(form: form)

        XCTAssertEqual(draft.boolValue("agree"), false)
        XCTAssertEqual(draft.selection("choices"), [])
        XCTAssertEqual(FormAnswerDraft.visibleFields(form).map(\.key), [
            "name", "count", "agree", "choices", "external",
        ])

        var updated = draft
        updated.setText("Roger", for: "name")
        XCTAssertEqual(updated.textValue("name"), "Roger")
        XCTAssertEqual(updated.inputText("name"), "Roger")
        updated.setNumberText("42", for: "count")
        XCTAssertEqual(updated.numberText("count"), "42.0")
    }

    func testMacStyleSubmitValidatesRequiredWithoutNumericCoercion() throws {
        let form = sampleForm()
        var draft = FormAnswerDraft(form: form)
        draft.setText("   ", for: "name")
        draft.setNumberText("42", for: "count")

        XCTAssertThrowsError(
            try draft.submitAnswers(
                for: form,
                coerceNumericText: false,
                validateExternalRequired: true
            )
        ) { error in
            XCTAssertEqual(
                error as? FormAnswerValidationError,
                .missing(title: "Name")
            )
        }

        draft.setText("Roger", for: "name")
        let answers = try draft.submitAnswers(
            for: form,
            coerceNumericText: false,
            validateExternalRequired: true
        )
        XCTAssertEqual(answers["name"], .text("Roger"))
        XCTAssertEqual(answers["count"], .number(42))
        XCTAssertNil(answers["external"])
    }

    func testIOSStyleSubmitCoercesNumericTextAndValidatesInteger() throws {
        let form = sampleForm()
        var draft = FormAnswerDraft(form: form)
        draft.setText("Roger", for: "name")
        draft.setText("4.5", for: "count")

        XCTAssertThrowsError(
            try draft.submitAnswers(
                for: form,
                coerceNumericText: true,
                validateExternalRequired: false
            )
        ) { error in
            XCTAssertEqual(
                error as? FormAnswerValidationError,
                .invalidNumber(title: "Count")
            )
        }

        draft.setText(" 42 ", for: "count")
        let answers = try draft.submitAnswers(
            for: form,
            coerceNumericText: true,
            validateExternalRequired: false
        )
        XCTAssertEqual(answers["name"], .text("Roger"))
        XCTAssertEqual(answers["count"], .number(42))
        XCTAssertNil(answers["external"])
    }

    func testIOSStyleSubmitRejectsEmptyRequiredMultiselect() {
        let form = FormRequest(
            id: "form-2",
            sessionId: "session-1",
            title: "Multi",
            fields: [
                FormField(key: "choices", type: "multiselect", title: "Choices", required: true)
            ]
        )
        let draft = FormAnswerDraft(form: form)
        XCTAssertThrowsError(
            try draft.submitAnswers(
                for: form,
                coerceNumericText: true,
                validateExternalRequired: false
            )
        ) { error in
            XCTAssertEqual(
                error as? FormAnswerValidationError,
                .missing(title: "Choices")
            )
        }
    }
}
