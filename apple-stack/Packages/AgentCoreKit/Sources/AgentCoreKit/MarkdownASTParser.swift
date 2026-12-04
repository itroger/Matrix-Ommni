import Foundation
import Markdown
import SwiftUI

/// Background Markdown parser.
///
/// Runs off the main actor: callers `await parse(...)` and receive a fully
/// `Sendable` block list, so SwiftUI never blocks on `Document(parsing:)`.
/// One parse does three things:
///
/// 1. strips `_elemwood…nclosed/` reasoning into a `ThinkingSection`
///    (tolerating the still-open, mid-stream state);
/// 2. auto-closes unterminated fences / inline code so half-written Swift
///    streaming out of the model never flickers between styles;
/// 3. walks the cmark-gfm AST and pre-renders every text-carrying block into
///    a styled `AttributedString` (TextKit 2 friendly — the views just wrap
///    the result in `Text(attributed)`).
public actor MarkdownASTParser {

    // MARK: - Reasoning separation

    /// Splits `_elemwood…nclosed/` (and the mid-stream unclosed variant) away
    /// from the answer body.
    static func extractThinking(_ raw: String) -> (thinking: ThinkingSection?, body: String) {
        guard let openRange = raw.range(of: "<think") else {
            return (nil, raw)
        }

        // Skip the remainder of the opening tag's line; models emit either
        // "<think>" alone or content directly after the tag.
        func endOfTagLine(after index: String.Index) -> String.Index {
            let rest = raw[index...]
            if let newline = rest.firstIndex(of: "\n") {
                return raw.index(after: newline)
            }
            return raw.endIndex
        }

        let contentStart = endOfTagLine(after: openRange.upperBound)

        if contentStart <= raw.endIndex,
           let closeRange = raw.range(of: "</think", range: contentStart..<raw.endIndex) {
            let content = String(raw[contentStart..<closeRange.lowerBound])
                .trimmingCharacters(in: .whitespacesAndNewlines)
            let bodyStart = endOfTagLine(after: closeRange.upperBound)
            let body = String(raw[bodyStart...])
                .trimmingCharacters(in: .whitespacesAndNewlines)
            return (ThinkingSection(text: content, closed: true), body)
        }

        // Still streaming: everything after the opening tag is reasoning.
        let content = String(raw[contentStart...])
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return (ThinkingSection(text: content, closed: false), "")
    }

    // MARK: - Unterminated syntax completion

    /// Appends the missing closing tokens for a fence or inline-code span
    /// that the model has opened but not yet closed mid-stream, so the
    /// half-emitted code renders as a (growing) code block instead of
    /// flipping between prose and code styles every 60ms.
    ///
    /// Tables get the same treatment: cmark requires a *data row* to form a
    /// table, so a stream that just emitted header + delimiter (or a
    /// half-written delimiter) would render as raw `|…|` text or vanish
    /// entirely. The table is completed in place so the header appears
    /// immediately and grows as data rows stream in.
    static func closeUnterminatedSyntaxes(_ text: String) -> String {
        guard !text.isEmpty else { return text }
        var result = text

        // 1. Odd number of ``` fence lines → close the open block.
        let lines = result.split(
            separator: "\n",
            omittingEmptySubsequences: false
        )
        let fenceCount = lines.filter { $0.hasPrefix("```") }.count
        if fenceCount % 2 == 1 {
            result += "\n```"
        }

        // 2. Odd number of backticks on the final line → close inline code.
        //    A fence line itself starts with ```, so it must not be mistaken
        //    for an unterminated inline span (that would append a stray `).
        if let lastLine = lines.last, !lastLine.hasPrefix("```") {
            let backticks = lastLine.filter { $0 == "`" }.count
            if backticks % 2 == 1 {
                result += "`"
            }
        }

        // 3. A table stopped at header(+half) delimiter → finish the delimiter
        //    and add one empty data row so cmark can form the table now.
        result = Self.closeUnterminatedTable(result)
        return result
    }

    /// Detects `…\n| A | B |\n|---` (delimiter complete or half-written) at
    /// the end of the stream and returns text with the delimiter completed
    /// plus an empty data row. Returns the input unchanged when the trailing
    /// structure is not a pending table.
    static func closeUnterminatedTable(_ text: String) -> String {
        var lines = text.split(separator: "\n", omittingEmptySubsequences: false)
        // Ignore trailing blank lines so the probe sees the real last line.
        while let last = lines.last, last.trimmingCharacters(in: .whitespaces).isEmpty {
            lines.removeLast()
        }
        guard let lastLine = lines.last else { return text }
        let delimiter = String(lastLine)

        // A delimiter row contains only `|`, `:`, `-` and spaces, with at
        // least one dash column.
        let compact = delimiter.filter { !$0.isWhitespace }
        guard compact.contains("-"),
              compact.allSatisfy({ $0 == "|" || $0 == ":" || $0 == "-" }),
              compact.contains("|") else {
            return text
        }

        // The header line sits directly above the delimiter.
        guard lines.count >= 2 else { return text }
        let headerLine = String(lines[lines.count - 2])
        let headerColumns = tableColumnCount(of: headerLine)
        guard headerColumns > 0 else { return text }

        let delimiterColumns = tableColumnCount(of: delimiter)
        // Complete a half-written delimiter (`|---` → `|---|---|`).
        var completedDelimiter = delimiter
        if !completedDelimiter.hasSuffix("|") {
            completedDelimiter += "|"
        }
        if delimiterColumns < headerColumns {
            completedDelimiter += String(
                repeating: "---|",
                count: headerColumns - delimiterColumns
            )
        } else if delimiterColumns > headerColumns {
            // Header is the shorter one mid-stream; wait for more output
            // instead of building a lopsided table.
            return text
        }

        lines[lines.count - 1] = Substring(completedDelimiter)
        // One empty data row lets cmark form the table; real rows replace it
        // as they stream in, and the final parse drops it naturally.
        lines.append(Substring("|" + String(repeating: " |", count: headerColumns - 1) + "|"))
        return lines.joined(separator: "\n")
    }

    /// `| A | B |` → 2; `A | B` → 2; `| A` → 1.
    static func tableColumnCount(of line: String) -> Int {
        let trimmed = line.trimmingCharacters(in: .whitespaces)
        guard !trimmed.isEmpty else { return 0 }
        var count = trimmed.filter { $0 == "|" }.count + 1
        if trimmed.hasPrefix("|") { count -= 1 }
        if trimmed.hasSuffix("|") { count -= 1 }
        return max(1, count)
    }

    // MARK: - Parsing

    private let theme: MarkdownTheme

    public init(theme: MarkdownTheme = .standard) {
        self.theme = theme
    }

    public func parse(_ rawMarkdown: String) -> MarkdownParseResult {
        let (thinking, body) = Self.extractThinking(rawMarkdown)
        let completed = Self.closeUnterminatedSyntaxes(body)
        let document = Document(parsing: completed)

        var blocks: [MarkdownBlock] = []
        for child in document.children {
            if let block = blockKind(for: child) {
                blocks.append(MarkdownBlock(index: blocks.count, kind: block))
            }
        }
        return MarkdownParseResult(thinking: thinking, blocks: blocks)
    }

    // MARK: - Block mapping

    private func blockKind(for markup: any Markup) -> BlockKind? {
        switch markup {
        case let paragraph as Paragraph:
            return .paragraph(inlineAttributedString(Array(paragraph.children)))

        case let heading as Heading:
            let size = theme.headingSizes[safe: heading.level - 1] ?? theme.baseFontSize
            let attributed = styledInline(
                Array(heading.children),
                size: size,
                weight: heading.level <= 2 ? .bold : .semibold,
                design: theme.headingDesign
            )
            return .heading(level: heading.level, attributed)

        case let codeBlock as CodeBlock:
            return .codeBlock(
                language: codeBlock.language?.lowercased(),
                code: codeBlock.code
            )

        case let quote as BlockQuote:
            // Inner paragraphs join with a line break; the view adds the
            // left rule + quiet background.
            var joined = AttributedString()
            var partCount = 0
            for child in quote.children {
                guard let paragraph = child as? Paragraph else { continue }
                if partCount > 0 { joined.append(AttributedString("\n")) }
                joined.append(
                    inlineAttributedString(Array(paragraph.children), color: theme.mutedColor)
                )
                partCount += 1
            }
            guard partCount > 0 else { return nil }
            return .blockquote(joined)

        case let ordered as OrderedList:
            return listKind(for: Array(ordered.children), ordered: true)

        case let unordered as UnorderedList:
            return listKind(for: Array(unordered.children), ordered: false)

        case let table as Markdown.Table:
            return tableKind(for: table)

        case is ThematicBreak:
            return .thematicBreak

        case let html as HTMLBlock:
            // Raw HTML has no native mapping; surface it as a plain paragraph
            // so the content is never silently dropped.
            let text = html.rawHTML.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !text.isEmpty else { return nil }
            var attributed = AttributedString(text)
            var container = AttributeContainer()
            container.swiftUI.font = .system(size: theme.codeFontSize, design: .monospaced)
            container.swiftUI.foregroundColor = theme.mutedColor
            attributed.setAttributes(container)
            return .paragraph(attributed)

        default:
            return nil
        }
    }

    private func listKind(for items: [any Markup], ordered: Bool) -> BlockKind? {
        var listItems: [MarkdownListItem] = []
        var position = 0
        for child in items {
            guard let item = child as? ListItem else { continue }
            // Flatten the item's paragraphs into one inline run.
            var inlineChildren: [any Markup] = []
            for inner in item.children {
                if let paragraph = inner as? Paragraph {
                    inlineChildren.append(contentsOf: paragraph.children)
                }
            }
            let content = inlineAttributedString(inlineChildren)
            let marker = ordered ? "\(position + 1)." : "•"
            listItems.append(
                MarkdownListItem(
                    id: "item-\(position)",
                    marker: marker,
                    content: content
                )
            )
            position += 1
        }
        guard !listItems.isEmpty else { return nil }
        return .list(ordered: ordered, items: listItems)
    }

    private func tableKind(for table: Markdown.Table) -> BlockKind? {
        var columns: [AttributedString] = []
        if let head = table.children.first(where: { $0 is Markdown.Table.Head })
            as? Markdown.Table.Head {
            columns = head.children.compactMap { cell in
                guard let cell = cell as? Markdown.Table.Cell else { return nil }
                return styledInline(
                    Array(cell.children),
                    size: theme.baseFontSize - 1,
                    weight: .semibold
                )
            }
        }
        guard !columns.isEmpty else { return nil }

        var rows: [[AttributedString]] = []
        if let body = table.children.first(where: { $0 is Markdown.Table.Body })
            as? Markdown.Table.Body {
            for child in body.children {
                guard let row = child as? Markdown.Table.Row else { continue }
                let cells = row.children.compactMap { cell -> AttributedString? in
                    guard let cell = cell as? Markdown.Table.Cell else { return nil }
                    return inlineAttributedString(Array(cell.children), size: theme.baseFontSize - 1)
                }
                guard cells.count == columns.count else { continue }
                rows.append(cells)
            }
        }
        guard !rows.isEmpty else { return nil }

        // GFM column alignment from the delimiter row.
        let alignments: [TableAlignment?] = table.columnAlignments.map { alignment in
            switch alignment {
            case .center: return TableAlignment.center
            case .right: return TableAlignment.right
            case .left, .none: return alignment == nil ? nil : TableAlignment.left
            }
        }
        return .table(columns: columns, rows: rows, alignments: alignments)
    }

    // MARK: - Inline rendering

    private func inlineAttributedString(
        _ children: [any Markup],
        size: CGFloat? = nil,
        weight: Font.Weight = .regular,
        color: Color? = nil,
        design: Font.Design = .default
    ) -> AttributedString {
        var builder = InlineTextBuilder(theme: theme, baseSize: size ?? theme.baseFontSize)
        builder.baseWeight = weight
        builder.baseColor = color
        builder.baseDesign = design
        for child in children {
            builder.visit(child)
        }
        return builder.output
    }

    private func styledInline(
        _ children: [any Markup],
        size: CGFloat,
        weight: Font.Weight,
        design: Font.Design = .default
    ) -> AttributedString {
        inlineAttributedString(children, size: size, weight: weight, design: design)
    }
}

// MARK: - Inline walker

/// `MarkupWalker` (a protocol with per-node default implementations) that
/// flattens inline markup (text, emphasis, links, inline code…) into one
/// styled `AttributedString`.
///
/// A value type so the walker's `mutating` protocol requirements map
/// naturally; instantiated per paragraph inside the parser actor, so it never
/// crosses isolation boundaries.
struct InlineTextBuilder: MarkupWalker {
    private(set) var output = AttributedString()

    private let theme: MarkdownTheme
    let baseSize: CGFloat
    var baseWeight: Font.Weight = .regular
    var baseColor: Color?
    var baseDesign: Font.Design = .default

    private var boldDepth = 0
    private var italicDepth = 0
    private var strikethroughDepth = 0
    private var codeDepth = 0
    private var pendingLink: URL?

    init(theme: MarkdownTheme, baseSize: CGFloat) {
        self.theme = theme
        self.baseSize = baseSize
    }

    mutating func visitText(_ text: Markdown.Text) {
        append(text.string)
    }

    mutating func visitStrong(_ strong: Strong) {
        boldDepth += 1
        descendInto(strong)
        boldDepth -= 1
    }

    mutating func visitEmphasis(_ emphasis: Emphasis) {
        italicDepth += 1
        descendInto(emphasis)
        italicDepth -= 1
    }

    mutating func visitStrikethrough(_ strikethrough: Strikethrough) {
        strikethroughDepth += 1
        descendInto(strikethrough)
        strikethroughDepth -= 1
    }

    mutating func visitInlineCode(_ inlineCode: InlineCode) {
        // Code content is plain text: append directly with code styling
        // instead of descending through the raw `Code` child.
        append(inlineCode.code, forceCodeStyling: true)
    }

    mutating func visitLink(_ link: Markdown.Link) {
        pendingLink = link.destination.flatMap(URL.init(string:))
        descendInto(link)
        pendingLink = nil
    }

    mutating func visitImage(_ image: Markdown.Image) {
        // No remote image loading in the native pipeline; render the alt text.
        append(" ")
        descendInto(image)
        append(" ")
    }

    mutating func visitSoftBreak(_ softBreak: SoftBreak) {
        append(" ")
    }

    mutating func visitLineBreak(_ lineBreak: LineBreak) {
        append("\n")
    }

    // MARK: - Styling

    private mutating func append(_ text: String, forceCodeStyling: Bool = false) {
        guard !text.isEmpty else { return }
        var attributed = AttributedString(text)
        attributed.setAttributes(runAttributes(forceCode: forceCodeStyling))
        output.append(attributed)
    }

    private func runAttributes(forceCode: Bool) -> AttributeContainer {
        var container = AttributeContainer()
        let inCode = forceCode || codeDepth > 0

        if inCode {
            container.swiftUI.font = .system(size: theme.codeFontSize, design: .monospaced)
            container.swiftUI.foregroundColor = theme.inlineCodeColor
            container.swiftUI.backgroundColor = theme.inlineCodeBackground
            return container
        }

        var font = Font.system(size: baseSize, weight: baseWeight, design: baseDesign)
        if boldDepth > 0 {
            font = .system(
                size: baseSize,
                weight: baseWeight == .bold ? .heavy : .bold,
                design: baseDesign
            )
        }
        if italicDepth > 0 {
            font = font.italic()
        }
        container.swiftUI.font = font

        container.swiftUI.foregroundColor = baseColor ?? .primary

        if strikethroughDepth > 0 {
            #if canImport(AppKit)
            container.appKit.strikethroughStyle = .single
            #elseif canImport(UIKit)
            container.uiKit.strikethroughStyle = .single
            #endif
        }
        if let link = pendingLink {
            container.swiftUI.foregroundColor = theme.accentColor
            container.foundation.link = link
        }
        return container
    }
}

private extension [CGFloat] {
    subscript(safe index: Int) -> CGFloat? {
        indices.contains(index) ? self[index] : nil
    }
}
