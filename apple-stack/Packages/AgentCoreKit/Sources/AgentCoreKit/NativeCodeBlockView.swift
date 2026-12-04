import Foundation
import Splash
import SwiftUI

/// Lightweight native code block: language badge + copy button in a top bar,
/// Splash-highlighted body with horizontal scrolling and text selection.
///
/// Splash highlighting runs off the main actor (a fresh `SyntaxHighlighter`
/// per call keeps it isolation-safe) and the resulting `AttributedString` is
/// `Sendable`, so the UI only ever receives finished, immutable data.
public struct NativeCodeBlockView: View {
    public let language: String?
    public let code: String

    @State private var highlighted: AttributedString?
    @State private var copied = false
    @State private var copyResetTask: Task<Void, Never>?

    public init(language: String?, code: String) {
        self.language = language
        self.code = code
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            // Top bar: language badge + copy action.
            HStack(spacing: 8) {
                Text(languageBadge)
                    .font(.system(size: 10.5, weight: .semibold, design: .monospaced))
                    .foregroundStyle(Color.secondary)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(Color.primary.opacity(0.06), in: Capsule())

                Spacer(minLength: 8)

                Button(action: copyCode) {
                    HStack(spacing: 4) {
                        Image(systemName: copied ? "checkmark" : "doc.on.doc")
                            .font(.system(size: 10.5, weight: .medium))
                        Text(copied ? "已复制" : "复制")
                            .font(.system(size: 11))
                    }
                    .foregroundStyle(copied ? Color.green : Color.secondary)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .help("复制代码")
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .overlay(alignment: .bottom) {
                Divider().opacity(0.6)
            }

            // Body: highlighted code, horizontally scrollable, selectable.
            ScrollView(.horizontal, showsIndicators: true) {
                Group {
                    if let highlighted {
                        Text(highlighted)
                    } else {
                        // Unhighlighted fallback while the background task
                        // runs: plain monospaced code, same metrics.
                        Text(code)
                            .font(.system(size: 12.5, design: .monospaced))
                            .foregroundStyle(.primary)
                    }
                }
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 12)
                .padding(.vertical, 10)
            }
        }
        .background(Color.primary.opacity(0.03), in: RoundedRectangle(cornerRadius: 10))
        .overlay(
            RoundedRectangle(cornerRadius: 10)
                .strokeBorder(Color.primary.opacity(0.12), lineWidth: 1)
        )
        .task(id: code) {
            highlighted = await Self.highlight(code: code)
        }
        .onDisappear {
            copyResetTask?.cancel()
        }
    }

    private var languageBadge: String {
        guard let language, !language.isEmpty else { return "text" }
        return language
    }

    private func copyCode() {
        Self.copyToClipboard(code)

        withAnimation(.easeInOut(duration: 0.15)) { copied = true }
        copyResetTask?.cancel()
        copyResetTask = Task {
            try? await Task.sleep(nanoseconds: 1_600_000_000)
            guard !Task.isCancelled else { return }
            withAnimation(.easeInOut(duration: 0.15)) { copied = false }
        }
    }

    // MARK: - Highlighting (background)

    /// Splash lexes and colors the code into a `Sendable` attributed string.
    /// A fresh `SyntaxHighlighter` is created per call, so this is safe to
    /// run from any executor. Splash emits a platform `NSAttributedString`,
    /// which converts losslessly into the Foundation `AttributedString` that
    /// SwiftUI `Text` consumes via TextKit 2.
    nonisolated static func highlight(code: String) async -> AttributedString {
        let font = Splash.Font(size: 12.5)
        let format = AttributedStringOutputFormat(
            theme: .sunset(withFont: font)
        )
        let highlighter = SyntaxHighlighter(format: format)
        let highlighted = highlighter.highlight(code)
        return AttributedString(highlighted)
    }

    // MARK: - Clipboard

    nonisolated static func copyToClipboard(_ text: String) {
        #if os(macOS)
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
        #elseif os(iOS)
        UIPasteboard.general.string = text
        #else
        #endif
    }
}
