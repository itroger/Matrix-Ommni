import Foundation

public extension AttributedString {
    /// Keep links inert inside selection controls and preserve literal block markers.
    init(formLabel text: String) {
        self = (try? AttributedString(
            markdown: text,
            options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        )) ?? AttributedString(text)
        self.link = nil
        if characters.isEmpty { self = AttributedString(text) }
    }
}
