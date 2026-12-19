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

    @State private var draft = FormAnswerDraft()
    @State private var errorText: String?

    private var visibleFields: [FormField] {
        FormAnswerDraft.visibleFields(form)
    }

    private func resetValues() {
        draft.reset(form: form)
        errorText = nil
    }

    private func submit() {
        do {
            let answer = try draft.submitAnswers(
                for: form,
                coerceNumericText: false,
                validateExternalRequired: true
            )
            errorText = nil
            onReply(form.id, answer)
        } catch {
            errorText = error.localizedDescription
        }
    }

    private func selectedList(_ key: String) -> [String] {
        draft.selection(key)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            // Header
            HStack(alignment: .top, spacing: 9) {
                Image(systemName: "bubble.left.and.bubble.right")
                    .font(.system(size: 12))
                    .foregroundStyle(palette.inkDim)
                    .padding(.top, 2)

                HStack(spacing: 8) {
                    Text(AttributedString(formLabel: form.title))
                        .font(.system(size: 13, weight: .medium))
                        .foregroundStyle(palette.ink)
                    Text("\(visibleFields.count) 项待填写")
                        .font(.system(size: 10.5, design: .monospaced))
                        .foregroundStyle(palette.inkDim)
                }
                Spacer(minLength: 6)
                Circle()
                    .fill(palette.terracotta)
                    .frame(width: 6, height: 6)
                    .padding(.top, 5)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
            .overlay(alignment: .bottom) {
                Rectangle()
                    .fill(palette.border.opacity(0.7))
                    .frame(height: 1)
            }

            // Fields
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    ForEach(visibleFields, id: \.key) { field in
                        formFieldView(field)
                    }
                }
                .padding(.horizontal, 16)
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
            .padding(.horizontal, 16)
            .padding(.vertical, 10)
            .overlay(alignment: .top) {
                Rectangle()
                    .fill(palette.border.opacity(0.7))
                    .frame(height: 1)
            }
        }
        .background(palette.surface, in: RoundedRectangle(cornerRadius: 16))
        .overlay(
            RoundedRectangle(cornerRadius: 16)
                .strokeBorder(palette.border, lineWidth: 1)
        )
        .frame(maxWidth: 700)
        .onAppear(perform: resetValues)
        .onChange(of: form.id) { _, _ in resetValues() }
    }

    // MARK: Fields

    @ViewBuilder
    private func formFieldView(_ field: FormField) -> some View {
        let label = field.title ?? field.key
        VStack(alignment: .leading, spacing: 5) {
            HStack(spacing: 6) {
                Text(AttributedString(formLabel: label))
                    .font(.system(size: 13, weight: .medium))
                    .foregroundStyle(palette.ink)
                if field.required == true {
                    Text("*").foregroundStyle(palette.crimson)
                }
            }

            if let description = field.description, !description.isEmpty {
                Text(AttributedString(formLabel: description))
                    .font(.system(size: 11.5))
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
                                draft.set(.list(list), for: field.key)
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
                            action: { draft.set(.text(option.value), for: field.key) }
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
                    Text(AttributedString(formLabel: option.label))
                        .font(.system(size: 13, weight: selected ? .medium : .regular))
                        .foregroundStyle(palette.ink)
                        .multilineTextAlignment(.leading)
                        .fixedSize(horizontal: false, vertical: true)
                    if let description = option.description, !description.isEmpty {
                        Text(AttributedString(formLabel: description))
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
                selected ? palette.surfaceActive.opacity(0.8) : Color.clear,
                in: RoundedRectangle(cornerRadius: 10)
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.wideHitPlain)
    }

    // MARK: Bindings

    private func boolBinding(_ key: String) -> Binding<Bool> {
        Binding(
            get: { draft.boolValue(key) },
            set: { draft.set(.bool($0), for: key) }
        )
    }

    private func boolText(_ key: String) -> String {
        draft.boolDisplayText(key)
    }

    private func textValue(_ key: String) -> String? {
        draft.textValue(key)
    }

    private func textBinding(_ key: String) -> Binding<String> {
        Binding(
            get: { draft.inputText(key) },
            set: { draft.setText($0, for: key) }
        )
    }

    private func numberTextBinding(_ key: String) -> Binding<String> {
        Binding(
            get: { draft.numberText(key) },
            set: { draft.setNumberText($0, for: key) }
        )
    }
}
