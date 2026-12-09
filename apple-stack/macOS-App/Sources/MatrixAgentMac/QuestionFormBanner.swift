import AgentCoreKit
import SwiftUI

/// Answerable OpenCode question form, aligned with the Web `FormBanner`:
/// numbered fields, card-style single/multi select, switch for booleans, and a
/// footer with cancel/submit. Rendered below the transcript while pending.
struct QuestionFormBanner: View {
    let form: FormRequest
    let palette: ClaudePalette
    let onReply: (String, [String: FormAnswerValue]) -> Void
    let onCancel: (String) -> Void

    @State private var values: [String: FormAnswerValue] = [:]
    @State private var errorText: String?

    private var visibleFields: [FormField] {
        form.fields.filter { $0.hidden != true }
    }

    private func resetValues() {
        var next: [String: FormAnswerValue] = [:]
        for field in form.fields {
            if let defaultValue = field.default {
                next[field.key] = defaultValue
            } else if field.type == "boolean" {
                next[field.key] = .bool(false)
            } else if field.type == "multiselect" {
                next[field.key] = .list([])
            }
        }
        values = next
        errorText = nil
    }

    private func submit() {
        for field in form.fields {
            guard field.required == true else { continue }
            let missing: Bool
            switch values[field.key] {
            case .none: missing = true
            case .some(.text(let text)): missing = text.trimmingCharacters(in: .whitespaces).isEmpty
            case .some(.list(let list)): missing = list.isEmpty
            case .some(.number(let number)): missing = number.isNaN
            case .some(.bool): missing = false
            }
            if missing {
                errorText = "请填写：\(field.title ?? field.key)"
                return
            }
        }

        var answer: [String: FormAnswerValue] = [:]
        for field in form.fields {
            guard field.type != "external" else { continue }
            if let value = values[field.key] {
                answer[field.key] = value
            }
        }
        errorText = nil
        onReply(form.id, answer)
    }

    private func selectedList(_ key: String) -> [String] {
        if case .list(let items)? = values[key] { return items }
        return []
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            // Header
            HStack(alignment: .top, spacing: 10) {
                Image(systemName: "bubble.left.and.bubble.right")
                    .font(.system(size: 13))
                    .foregroundStyle(palette.amber)
                    .frame(width: 26, height: 26, alignment: .center)
                    .background(palette.amber.opacity(0.14), in: RoundedRectangle(cornerRadius: 7))

                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 8) {
                        Text(form.title)
                            .font(.system(size: 13.5, weight: .semibold))
                            .foregroundStyle(palette.ink)
                        Text("\(visibleFields.count) 项待填写")
                            .font(.system(size: 10, design: .monospaced))
                            .foregroundStyle(palette.amber)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 2)
                            .background(palette.amber.opacity(0.1), in: Capsule())
                            .overlay(Capsule().strokeBorder(palette.amber.opacity(0.3), lineWidth: 1))
                    }
                    Text("OpenCode 需要你的输入才能继续执行。")
                        .font(.system(size: 11.5))
                        .foregroundStyle(palette.inkDim)
                }
                Spacer(minLength: 6)
                PulsingDot(color: palette.amber)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
            .background(palette.amber.opacity(0.06))
            .overlay(alignment: .bottom) {
                Rectangle()
                    .fill(palette.border.opacity(0.6))
                    .frame(height: 1)
                    .padding(.horizontal, 14)
            }

            // Fields
            ScrollView {
                VStack(alignment: .leading, spacing: 15) {
                    ForEach(Array(visibleFields.enumerated()), id: \.element.key) { index, field in
                        formFieldView(field, index: index)
                    }
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 12)
            }
            .frame(maxHeight: 320)

            // Footer
            HStack(spacing: 10) {
                Text(errorText ?? "带 * 为必填项，提交后 agent 将继续执行。")
                    .font(.system(size: 11))
                    .foregroundStyle(errorText == nil ? palette.inkDim : palette.crimson)
                    .lineLimit(2)
                Spacer(minLength: 8)
                Button {
                    onCancel(form.id)
                } label: {
                    Text("取消")
                        .font(.system(size: 12))
                        .foregroundStyle(palette.inkMuted)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 6)
                        .background(palette.surfaceHover, in: RoundedRectangle(cornerRadius: 8))
                }
                .buttonStyle(.wideHitPlain)

                Button {
                    submit()
                } label: {
                    HStack(spacing: 5) {
                        Image(systemName: "checkmark")
                            .font(.system(size: 11, weight: .semibold))
                        Text("提交回答")
                            .font(.system(size: 12, weight: .medium))
                    }
                    .foregroundStyle(.white)
                    .padding(.horizontal, 13)
                    .padding(.vertical, 6)
                    .background(palette.terracotta, in: RoundedRectangle(cornerRadius: 8))
                }
                .buttonStyle(.wideHitPlain)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
            .background(palette.sidebar.opacity(0.4))
        }
        .background(palette.surface, in: RoundedRectangle(cornerRadius: 14))
        .overlay(
            RoundedRectangle(cornerRadius: 14)
                .strokeBorder(palette.amber.opacity(0.4), lineWidth: 1)
        )
        .frame(maxWidth: 700)
        .onAppear(perform: resetValues)
        .onChange(of: form.id) { _, _ in resetValues() }
    }

    // MARK: Fields

    @ViewBuilder
    private func formFieldView(_ field: FormField, index: Int) -> some View {
        let label = field.title ?? field.key
        VStack(alignment: .leading, spacing: 5) {
            HStack(spacing: 6) {
                Text(String(format: "%02d", index + 1))
                    .font(.system(size: 10.5, design: .monospaced))
                    .foregroundStyle(palette.inkDim)
                Text(label)
                    .font(.system(size: 12.5, weight: .medium))
                    .foregroundStyle(palette.ink)
                if field.required == true {
                    Text("*").foregroundStyle(palette.crimson)
                }
            }

            if let description = field.description, !description.isEmpty {
                Text(description)
                    .font(.system(size: 11))
                    .foregroundStyle(palette.inkDim)
                    .fixedSize(horizontal: false, vertical: true)
            }

            if field.type == "boolean" {
                Toggle(isOn: boolBinding(field.key)) {
                    Text(boolText(field.key))
                        .font(.system(size: 11.5))
                        .foregroundStyle(palette.inkMuted)
                }
                .toggleStyle(.switch)
            } else if field.type == "multiselect" {
                VStack(spacing: 6) {
                    ForEach(field.options ?? [], id: \.value) { option in
                        let selected = selectedList(field.key).contains(option.value)
                        optionRow(
                            option: option,
                            multiple: true,
                            selected: selected,
                            action: {
                                var list = selectedList(field.key)
                                if selected {
                                    list.removeAll { $0 == option.value }
                                } else {
                                    list.append(option.value)
                                }
                                values[field.key] = .list(list)
                            }
                        )
                    }
                }
            } else if let options = field.options, !options.isEmpty {
                VStack(spacing: 6) {
                    ForEach(options, id: \.value) { option in
                        optionRow(
                            option: option,
                            multiple: false,
                            selected: textValue(field.key) == option.value,
                            action: { values[field.key] = .text(option.value) }
                        )
                    }
                }
            } else if field.type == "number" || field.type == "integer" {
                TextField(
                    "",
                    text: numberTextBinding(field.key),
                    onCommit: submit
                )
                .textFieldStyle(.plain)
                .font(.system(size: 12.5, design: .monospaced))
                .foregroundStyle(palette.ink)
                .padding(.horizontal, 10)
                .padding(.vertical, 7)
                .background(palette.canvas, in: RoundedRectangle(cornerRadius: 9))
                .overlay(RoundedRectangle(cornerRadius: 9).strokeBorder(palette.border, lineWidth: 1))
            } else if field.type == "external" {
                if let rawURL = field.url.flatMap(URL.init(string:)),
                   let safeURL = WebIntentGuard.browserSafeURL(rawURL) {
                    Link("打开外部表单", destination: safeURL)
                        .font(.system(size: 12.5))
                        .foregroundStyle(palette.amber)
                }
            } else {
                TextField(
                    field.placeholder ?? "",
                    text: textBinding(field.key),
                    onCommit: submit
                )
                .textFieldStyle(.plain)
                .font(.system(size: 12.5))
                .foregroundStyle(palette.ink)
                .padding(.horizontal, 10)
                .padding(.vertical, 7)
                .background(palette.canvas, in: RoundedRectangle(cornerRadius: 9))
                .overlay(RoundedRectangle(cornerRadius: 9).strokeBorder(palette.border, lineWidth: 1))
            }
        }
        .padding(.leading, 22)
    }

    private func optionRow(
        option: FormOption,
        multiple: Bool,
        selected: Bool,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            HStack(alignment: .top, spacing: 9) {
                Group {
                    if multiple {
                        RoundedRectangle(cornerRadius: 4)
                            .strokeBorder(
                                selected ? palette.terracotta : palette.borderStrong,
                                lineWidth: 1
                            )
                            .frame(width: 15, height: 15)
                            .overlay {
                                if selected {
                                    RoundedRectangle(cornerRadius: 4)
                                        .fill(palette.terracotta)
                                        .frame(width: 9, height: 9)
                                }
                            }
                    } else {
                        Circle()
                            .strokeBorder(
                                selected ? palette.terracotta : palette.borderStrong,
                                lineWidth: 1
                            )
                            .frame(width: 15, height: 15)
                            .overlay {
                                if selected {
                                    Circle()
                                        .fill(palette.terracotta)
                                        .frame(width: 9, height: 9)
                                }
                            }
                    }
                }
                .padding(.top, 2)

                VStack(alignment: .leading, spacing: 2) {
                    Text(option.label)
                        .font(.system(size: 12.5, weight: selected ? .medium : .regular))
                        .foregroundStyle(selected ? palette.ink : palette.inkMuted)
                        .multilineTextAlignment(.leading)
                        .fixedSize(horizontal: false, vertical: true)
                    if let description = option.description, !description.isEmpty {
                        Text(description)
                            .font(.system(size: 11))
                            .foregroundStyle(palette.inkDim)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 7)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                selected ? palette.terracotta.opacity(0.07) : palette.canvas.opacity(0.7),
                in: RoundedRectangle(cornerRadius: 10)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 10)
                    .strokeBorder(
                        selected ? palette.terracotta.opacity(0.55) : palette.border,
                        lineWidth: 1
                    )
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.wideHitPlain)
    }

    // MARK: Bindings

    private func boolBinding(_ key: String) -> Binding<Bool> {
        Binding(
            get: {
                if case .bool(let value)? = values[key] { return value }
                return false
            },
            set: { values[key] = .bool($0) }
        )
    }

    private func boolText(_ key: String) -> String {
        if case .bool(let value)? = values[key], value { return "是" }
        return "否"
    }

    private func textValue(_ key: String) -> String? {
        if case .text(let value)? = values[key] { return value }
        return nil
    }

    private func textBinding(_ key: String) -> Binding<String> {
        Binding(
            get: { textValue(key) ?? "" },
            set: { values[key] = .text($0) }
        )
    }

    private func numberTextBinding(_ key: String) -> Binding<String> {
        Binding(
            get: {
                if case .number(let value)? = values[key] { return String(value) }
                return ""
            },
            set: { text in
                let trimmed = text.trimmingCharacters(in: .whitespaces)
                if let number = Double(trimmed) {
                    values[key] = .number(number)
                } else if trimmed.isEmpty {
                    values[key] = .text("")
                } else {
                    values[key] = .text(trimmed)
                }
            }
        )
    }
}

/// A single pulsing status dot (banner pending indicator).
private struct PulsingDot: View {
    let color: Color
    @State private var animating = false

    var body: some View {
        Circle()
            .fill(color)
            .frame(width: 6, height: 6)
            .opacity(animating ? 1.0 : 0.35)
            .animation(.easeInOut(duration: 0.9).repeatForever(), value: animating)
            .onAppear { animating = true }
    }
}
