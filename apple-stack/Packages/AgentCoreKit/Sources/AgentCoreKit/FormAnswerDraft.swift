import Foundation

/// Validation failures surfaced by the shared question-form answer state.
public enum FormAnswerValidationError: Error, Equatable, LocalizedError, Sendable {
    case missing(title: String)
    case invalidNumber(title: String)

    public var errorDescription: String? {
        switch self {
        case .missing(let title):
            return "请填写：\(title)"
        case .invalidNumber(let title):
            return "请输入有效数字：\(title)"
        }
    }
}

/// Platform-independent question-form draft used by the macOS form banner and
/// the iOS question sheet. It owns default initialization, field selection
/// helpers, and submit validation/payload projection.
public struct FormAnswerDraft: Sendable, Equatable {
    public private(set) var values: [String: FormAnswerValue]

    public init(values: [String: FormAnswerValue] = [:]) {
        self.values = values
    }

    public init(form: FormRequest) {
        self.values = Self.initialValues(for: form)
    }

    public static func initialValues(for form: FormRequest) -> [String: FormAnswerValue] {
        var values: [String: FormAnswerValue] = [:]
        for field in form.fields {
            if let defaultValue = field.default {
                values[field.key] = defaultValue
            } else if field.type == "boolean" {
                values[field.key] = .bool(false)
            } else if field.type == "multiselect" {
                values[field.key] = .list([])
            }
        }
        return values
    }

    public static func visibleFields(_ form: FormRequest) -> [FormField] {
        form.fields.filter { $0.hidden != true }
    }

    public mutating func reset(form: FormRequest) {
        values = Self.initialValues(for: form)
    }

    public func value(for key: String) -> FormAnswerValue? {
        values[key]
    }

    public mutating func set(_ value: FormAnswerValue?, for key: String) {
        values[key] = value
    }

    public func selection(_ key: String) -> [String] {
        if case .list(let items)? = values[key] { return items }
        return []
    }

    public func boolValue(_ key: String) -> Bool {
        if case .bool(let value)? = values[key] { return value }
        return false
    }

    public func boolDisplayText(_ key: String) -> String {
        boolValue(key) ? "是" : "否"
    }

    public func textValue(_ key: String) -> String? {
        if case .text(let value)? = values[key] { return value }
        return nil
    }

    public func inputText(_ key: String) -> String {
        if case .text(let value)? = values[key] { return value }
        if case .number(let value)? = values[key] { return String(value) }
        return ""
    }

    public func numberText(_ key: String) -> String {
        if case .number(let value)? = values[key] { return String(value) }
        return ""
    }

    public mutating func setText(_ text: String, for key: String) {
        values[key] = .text(text)
    }

    /// Updates a number/integer field from its text input. Numeric strings are
    /// stored as `.number`; other non-empty values remain `.text` so required
    /// validation can reject them.
    public mutating func setNumberText(_ text: String, for key: String) {
        let trimmed = text.trimmingCharacters(in: .whitespaces)
        if let number = Double(trimmed) {
            values[key] = .number(number)
        } else if trimmed.isEmpty {
            values[key] = .text("")
        } else {
            values[key] = .text(trimmed)
        }
    }

    public func submitAnswers(
        for form: FormRequest,
        coerceNumericText: Bool,
        validateExternalRequired: Bool
    ) throws -> [String: FormAnswerValue] {
        if coerceNumericText {
            return try coercedSubmitAnswers(for: form)
        }
        if validateExternalRequired {
            for field in form.fields where field.required == true {
                if Self.isMissing(values[field.key]) {
                    throw FormAnswerValidationError.missing(title: field.title ?? field.key)
                }
            }
        }
        var answer: [String: FormAnswerValue] = [:]
        for field in form.fields where field.type != "external" {
            if let value = values[field.key] {
                answer[field.key] = value
            }
        }
        return answer
    }

    private func coercedSubmitAnswers(
        for form: FormRequest
    ) throws -> [String: FormAnswerValue] {
        var result: [String: FormAnswerValue] = [:]
        for field in form.fields where field.type != "external" {
            var value = values[field.key]
            if case .text(let text)? = value {
                let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
                if trimmed.isEmpty {
                    value = nil
                } else if field.type == "integer" || field.type == "number" {
                    guard let number = Double(trimmed), number.isFinite,
                        field.type != "integer" || number.rounded() == number
                    else {
                        throw FormAnswerValidationError.invalidNumber(
                            title: field.title ?? field.key
                        )
                    }
                    value = .number(number)
                }
            }
            if field.required == true, value == nil || value == .list([]) {
                throw FormAnswerValidationError.missing(title: field.title ?? field.key)
            }
            if let value {
                result[field.key] = value
            }
        }
        return result
    }

    private static func isMissing(_ value: FormAnswerValue?) -> Bool {
        switch value {
        case .none:
            return true
        case .some(.text(let text)):
            return text.trimmingCharacters(in: .whitespaces).isEmpty
        case .some(.list(let list)):
            return list.isEmpty
        case .some(.number(let number)):
            return number.isNaN
        case .some(.bool):
            return false
        }
    }
}
