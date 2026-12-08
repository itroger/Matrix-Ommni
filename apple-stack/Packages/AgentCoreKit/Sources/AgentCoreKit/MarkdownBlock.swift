import Foundation
import SwiftUI

// MARK: - Theme

/// Cross-platform (macOS / iOS) semantic colors and type metrics used by the
/// markdown engine. Defaults mirror the Web workbench's `.claude-streamdown`
/// prose scale: 15px body on a 1.7 line-height, 14px block rhythm, serif
/// headings with tight tracking.
public struct MarkdownTheme: Sendable {
    /// Base body font size (Web: 0.9375rem = 15px).
    public let baseFontSize: CGFloat
    /// Extra per-line spacing so the body lands on a 1.7 line-height
    /// (Web: `line-height: 1.7` ≈ lineSpacing 7pt at 15pt text).
    public let bodyLineSpacing: CGFloat
    /// Vertical rhythm between blocks (Web collapsed margins ≈ 0.875rem).
    public let blockSpacing: CGFloat
    /// Monospace font size for inline code and code blocks.
    public let codeFontSize: CGFloat
    /// Heading sizes for levels 1...6 (Web: 1.5/1.25/1.075/1/0.9375rem).
    public let headingSizes: [CGFloat]
    /// Heading typeface (Web headings use `--font-serif`).
    public let headingDesign: Font.Design
    /// Accent used for links and the reasoning side line.
    public let accentColor: Color
    /// Foreground used for inline code text.
    public let inlineCodeColor: Color
    /// Background pill behind inline code.
    public let inlineCodeBackground: Color
    /// Subtle background used for GFM table zebra stripes.
    public let tableStripeBackground: Color
    /// Border color for code blocks and table grids.
    public let blockBorderColor: Color
    /// Muted foreground used for badges and meta text.
    public let mutedColor: Color

    public init(
        baseFontSize: CGFloat = 15,
        bodyLineSpacing: CGFloat = 7,
        blockSpacing: CGFloat = 14,
        codeFontSize: CGFloat = 12.5,
        headingSizes: [CGFloat] = [24, 20, 17, 16, 15, 14.5],
        headingDesign: Font.Design = .serif,
        accentColor: Color = .accentColor,
        inlineCodeColor: Color = Color(red: 0.72, green: 0.35, blue: 0.22),
        inlineCodeBackground: Color = Color.primary.opacity(0.06),
        tableStripeBackground: Color = Color.primary.opacity(0.035),
        blockBorderColor: Color = Color.primary.opacity(0.12),
        mutedColor: Color = .secondary
    ) {
        self.baseFontSize = baseFontSize
        self.bodyLineSpacing = bodyLineSpacing
        self.blockSpacing = blockSpacing
        self.codeFontSize = codeFontSize
        self.headingSizes = headingSizes
        self.headingDesign = headingDesign
        self.accentColor = accentColor
        self.inlineCodeColor = inlineCodeColor
        self.inlineCodeBackground = inlineCodeBackground
        self.tableStripeBackground = tableStripeBackground
        self.blockBorderColor = blockBorderColor
        self.mutedColor = mutedColor
    }

    public static let standard = MarkdownTheme()
}

// MARK: - Block model

/// GFM column alignment taken from the delimiter row (`:---`, `:---:`, `---:`).
public enum TableAlignment: Sendable, Equatable {
    case left
    case center
    case right
}

/// One resolved, renderable block produced by `MarkdownASTParser`.
///
/// Blocks are *flat* (no nesting) and carry either a pre-rendered
/// `AttributedString` (paragraph/heading/quote/list item) or structured data
/// (code block, GFM table). The native streaming transcript view this fed has
/// been retired — chat rendering now goes through the shared WKWebView
/// bundle (@matrix-agent/markdown-renderer) — so this model is kept only for
/// the parser's own consumers.
public enum BlockKind: Sendable, Equatable {
    /// Plain paragraph with inline formatting already baked in.
    case paragraph(AttributedString)
    /// Heading with level 1...6.
    case heading(level: Int, AttributedString)
    /// Block quote; multiple inner paragraphs joined with a line break.
    case blockquote(AttributedString)
    /// Ordered (`1. 2. …`) or unordered (`- *`) list.
    case list(ordered: Bool, items: [MarkdownListItem])
    /// Fenced / indented code block with an optional language hint.
    case codeBlock(language: String?, code: String)
    /// GFM table: header cells + body rows (inline formatting included) plus
    /// per-column alignment from the delimiter row.
    case table(
        columns: [AttributedString],
        rows: [[AttributedString]],
        alignments: [TableAlignment?]
    )
    /// `---` / `***` thematic break.
    case thematicBreak

    /// Stable tag embedded into block ids (content-independent so existing
    /// blocks keep their identity while streaming appends new ones).
    var tag: String {
        switch self {
        case .paragraph: return "p"
        case .heading: return "h"
        case .blockquote: return "q"
        case .list: return "l"
        case .codeBlock: return "c"
        case .table: return "t"
        case .thematicBreak: return "hr"
        }
    }
}

/// A single list entry: its marker (`•`, `1.`) and styled content.
public struct MarkdownListItem: Sendable, Equatable, Identifiable {
    public let id: String
    public let marker: String
    public let content: AttributedString

    public init(id: String, marker: String, content: AttributedString) {
        self.id = id
        self.marker = marker
        self.content = content
    }
}

/// Identifiable wrapper: `id` derives from the block's index and kind tag, so
/// ids are deterministic across re-parses and stable while blocks stream in.
public struct MarkdownBlock: Sendable, Identifiable, Equatable {
    public let id: String
    public let kind: BlockKind

    public init(index: Int, kind: BlockKind) {
        self.id = "block-\(index)-\(kind.tag)"
        self.kind = kind
    }
}

// MARK: - Reasoning separation

/// The `<think>…</think>` chain-of-thought stripped out before parsing.
///
/// `closed == false` means the reasoning block is still streaming (the model
/// has not emitted `</think>` yet), which the UI renders as an actively
/// pulsing fold.
public struct ThinkingSection: Sendable, Equatable {
    public let text: String
    public let closed: Bool

    public init(text: String, closed: Bool) {
        self.text = text
        self.closed = closed
    }
}

/// Full output of one background parse: separated reasoning + body blocks.
public struct MarkdownParseResult: Sendable, Equatable {
    public let thinking: ThinkingSection?
    public let blocks: [MarkdownBlock]

    public init(thinking: ThinkingSection?, blocks: [MarkdownBlock]) {
        self.thinking = thinking
        self.blocks = blocks
    }

    public static let empty = MarkdownParseResult(thinking: nil, blocks: [])
}
