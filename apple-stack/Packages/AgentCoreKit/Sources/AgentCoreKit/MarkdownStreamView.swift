import SwiftUI

/// Pure-native, zero-WebView streaming Markdown renderer.
///
/// Pipeline: raw text → (60ms-throttled) background actor parse →
/// `[MarkdownBlock]` → one native view per block inside a `LazyVStack`.
/// Stable per-block ids (`block-\(index)-\(tag)`) mean a streaming append
/// only invalidates the trailing block; everything above stays frozen.
public struct MarkdownStreamView: View {
    public let rawMarkdown: String
    public var isStreaming: Bool = false
    public var theme: MarkdownTheme = .standard

    /// Stream parse throttle: at 60+ tokens/s this coalesces ~4 token batches
    /// into one re-layout while keeping perceived latency under 100ms.
    private static let streamingThrottle: Duration = .milliseconds(60)

    /// Shared background parser. Actors are reference types; one shared
    /// instance keeps parses FIFO and off the main actor.
    private static let parser = MarkdownASTParser()

    @State private var result: MarkdownParseResult = .empty
    @State private var thinkingExpanded = false
    @State private var lastParseAt: ContinuousClock.Instant?
    @State private var isThinkingPulsing = false

    public init(
        rawMarkdown: String,
        isStreaming: Bool = false,
        theme: MarkdownTheme = .standard
    ) {
        self.rawMarkdown = rawMarkdown
        self.isStreaming = isStreaming
        self.theme = theme
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            if let thinking = result.thinking, !thinking.text.isEmpty {
                thinkingPanel(thinking)
            }

            LazyVStack(alignment: .leading, spacing: theme.blockSpacing) {
                ForEach(result.blocks) { block in
                    blockView(block)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .task(id: rawMarkdown) {
            await scheduleParse()
        }
    }

    // MARK: - Throttled parse scheduling

    /// `.task(id: rawMarkdown)` restarts on every emitted chunk and cancels
    /// the superseded run, which is exactly the throttle we want: mid-stream
    /// updates wait for the remainder of the 60ms window (earlier task
    /// restarts are cancelled and never parse), and the final
    /// `isStreaming == false` run executes immediately.
    private func scheduleParse() async {
        if !isStreaming {
            await runParse()
            return
        }

        let now = ContinuousClock.now
        if let last = lastParseAt {
            let elapsed = now - last
            if elapsed < Self.streamingThrottle {
                let remaining = Self.streamingThrottle - elapsed
                do {
                    try await Task.sleep(for: remaining)
                } catch {
                    return // superseded by a newer chunk: skip entirely
                }
            }
        }
        await runParse()
    }

    private func runParse() async {
        let text = rawMarkdown
        guard !Task.isCancelled else { return }
        let parsed = await Self.parser.parse(text)
        guard !Task.isCancelled else { return }
        result = parsed
        lastParseAt = .now
    }

    // MARK: - Thinking fold

    @ViewBuilder
    private func thinkingPanel(_ thinking: ThinkingSection) -> some View {
        let streamingThought = isStreaming && !thinking.closed

        DisclosureGroup(isExpanded: $thinkingExpanded) {
            ScrollView {
                Text(thinking.text)
                    .font(.system(size: 12))
                    .foregroundStyle(Color.secondary)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .textSelection(.enabled)
            }
            .frame(maxHeight: 280)
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .background(Color.primary.opacity(0.03), in: RoundedRectangle(cornerRadius: 10))
            .overlay(alignment: .leading) {
                RoundedRectangle(cornerRadius: 1.5)
                    .fill(theme.accentColor.opacity(0.35))
                    .frame(width: 2)
                    .padding(.vertical, 8)
            }
            .padding(.top, 6)
        } label: {
            HStack(spacing: 7) {
                if streamingThought {
                    ThinkingIndicator(accent: theme.accentColor)
                } else {
                    Image(systemName: "sparkles")
                        .font(.system(size: 10))
                        .foregroundStyle(theme.accentColor.opacity(0.75))
                }
                Text(streamingThought ? "正在思考" : "思考过程")
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(Color.secondary)
                Image(systemName: "chevron.down")
                    .font(.system(size: 9, weight: .semibold))
                    .foregroundStyle(Color.secondary)
                    .rotationEffect(.degrees(thinkingExpanded ? 180 : 0))
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 5)
            .background(Color.primary.opacity(0.04), in: Capsule())
            .overlay(
                Capsule().strokeBorder(Color.primary.opacity(0.1), lineWidth: 1)
            )
            .contentShape(Rectangle())
        }
        .onAppear {
            isThinkingPulsing = streamingThought
        }
        .onChange(of: streamingThought) { _, active in
            isThinkingPulsing = active
        }
    }

    // MARK: - Block rendering

    @ViewBuilder
    private func blockView(_ block: MarkdownBlock) -> some View {
        switch block.kind {
        case .paragraph(let attributed):
            Text(attributed)
                .lineSpacing(theme.bodyLineSpacing)
                .fixedSize(horizontal: false, vertical: true)
                .textSelection(.enabled)

        case .heading(let level, let attributed):
            Text(attributed)
                .padding(.top, level <= 2 ? 4 : 2)
                .fixedSize(horizontal: false, vertical: true)
                .textSelection(.enabled)

        case .blockquote(let attributed):
            HStack(alignment: .top, spacing: 10) {
                RoundedRectangle(cornerRadius: 1.5)
                    .fill(theme.accentColor.opacity(0.4))
                    .frame(width: 2.5)
                Text(attributed)
                    .lineSpacing(theme.bodyLineSpacing - 2)
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
            }
            .padding(.vertical, 1)

        case .list(let ordered, let items):
            VStack(alignment: .leading, spacing: theme.bodyLineSpacing - 3) {
                ForEach(items) { item in
                    HStack(alignment: .top, spacing: 8) {
                        Text(item.marker)
                            .font(.system(size: theme.baseFontSize, weight: .medium))
                            .foregroundStyle(Color.secondary)
                            .monospacedDigit()
                        Text(item.content)
                            .lineSpacing(theme.bodyLineSpacing - 3)
                            .fixedSize(horizontal: false, vertical: true)
                            .textSelection(.enabled)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
            .padding(.leading, ordered ? 2 : 6)

        case .codeBlock(let language, let code):
            NativeCodeBlockView(language: language, code: code)

        case .table(let columns, let rows, let alignments):
            let columnCount = columns.count
            ScrollView(.horizontal, showsIndicators: true) {
                Grid(alignment: .topLeading, horizontalSpacing: 0, verticalSpacing: 0) {
                    // Header row: bold cells, tinted background, divider below.
                    GridRow {
                        ForEach(Array(columns.enumerated()), id: \.offset) { index, column in
                            Text(column)
                                .lineSpacing(theme.bodyLineSpacing - 4)
                                .padding(.horizontal, 12)
                                .padding(.vertical, 8)
                                .frame(
                                    maxWidth: .infinity,
                                    alignment: frameAlignment(columnAlignment(at: index, in: alignments))
                                )
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                    .background(Color.primary.opacity(0.045), in: Rectangle())
                    .overlay(alignment: .bottom) {
                        Rectangle()
                            .fill(Color.primary.opacity(0.14))
                            .frame(height: 1)
                    }

                    ForEach(Array(rows.enumerated()), id: \.offset) { rowIndex, row in
                        GridRow {
                            ForEach(Array(row.enumerated()), id: \.offset) { index, cell in
                                Text(cell)
                                    .lineSpacing(theme.bodyLineSpacing - 4)
                                    .padding(.horizontal, 12)
                                    .padding(.vertical, 7)
                                    .frame(
                                        maxWidth: .infinity,
                                        alignment: frameAlignment(columnAlignment(at: index, in: alignments))
                                    )
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                        }
                        .background(
                            rowIndex % 2 == 1
                                ? theme.tableStripeBackground
                                : Color.clear,
                            in: Rectangle()
                        )
                        .overlay(alignment: .bottom) {
                            if rowIndex < rows.count - 1 {
                                Rectangle()
                                    .fill(Color.primary.opacity(0.06))
                                    .frame(height: 1)
                            }
                        }
                    }
                }
                // Give the grid a sensible minimum width when a table has few
                // columns, so header tint & stripes span a consistent area.
                .frame(minWidth: CGFloat(columnCount * 110))
            }
            .overlay(
                RoundedRectangle(cornerRadius: 10)
                    .strokeBorder(theme.blockBorderColor, lineWidth: 1)
            )
            .clipShape(RoundedRectangle(cornerRadius: 10))

        case .thematicBreak:
            Divider()
                .padding(.vertical, 2)
        }
    }

    private func frameAlignment(_ alignment: TableAlignment?) -> Alignment {
        switch alignment {
        case .center: return .center
        case .right: return .trailing
        case .left, .none: return .leading
        }
    }

    private func columnAlignment(at index: Int, in alignments: [TableAlignment?]) -> TableAlignment? {
        alignments.indices.contains(index) ? alignments[index] : nil
    }
}

// MARK: - Thinking indicator

/// Three-dot pulse matching the Web/macOS reasoning capsule while the chain
/// of thought is still streaming.
private struct ThinkingIndicator: View {
    let accent: Color
    @State private var animating = false

    var body: some View {
        HStack(spacing: 3) {
            ForEach(0..<3, id: \.self) { index in
                Circle()
                    .fill(accent)
                    .frame(width: 3, height: 3)
                    .opacity(animating ? 1.0 : 0.3)
                    .animation(
                        .easeInOut(duration: 0.55).repeatForever()
                            .delay(Double(index) * 0.16),
                        value: animating
                    )
            }
        }
        .onAppear { animating = true }
    }
}

// MARK: - Preview: simulated 120fps-friendly streaming

#if DEBUG
/// Simulates a local mlx-lm style stream: reasoning block, then an answer
/// with headings, inline formatting, an unclosed fence that keeps growing,
/// a GFM table, and a list — delivered token-by-token at ~80ms intervals.
private struct MarkdownStreamingPreview: View {
    @State private var text = ""
    @State private var streaming = true

    private static let fullDocument = """
    <think>
    用户要求演示流式渲染。
    我需要覆盖：标题、加粗、行内代码、表格、列表，以及一段正在输出的代码围栏。
    先输出概述，再演示未闭合围栏的自动补全。
    </think>
    ## 原生 Markdown 流式渲染

    这是一段**加粗**、*斜体*、~~删除线~~ 与 `inline code` 混排的正文，支持 [链接](https://developer.apple.com)。

    ### 特性清单
    - 后台 actor 解析，主线程零阻塞
    - 60ms 节流，适配 60+ tokens/s
    - 稳定块级 id，历史块冻结
    1. 块级增量渲染
    2. Splash 代码高亮
    3. GFM 表格

    ```swift
    struct Demo: View {
        let title: String
        var body: some View {
            Text(title)
        }
    }
    ```

    | 模块 | 技术 | 状态 |
    |---|---|---|
    | 解析 | swift-markdown | ✅ |
    | 高亮 | Splash | ✅ |
    | 渲染 | SwiftUI 原生 | ✅ |
    """

    private var chunks: [String] {
        Self.fullDocument.map { String($0) }
    }

    var body: some View {
        ScrollView {
            MarkdownStreamView(rawMarkdown: text, isStreaming: streaming)
                .padding(24)
                .frame(maxWidth: 720, alignment: .leading)
        }
        .task {
            // Re-chunk every 3 characters: simulates multi-char token batches.
            let pieces = stride(from: 0, to: chunks.count, by: 3).map { offset in
                chunks[offset..<min(offset + 3, chunks.count)].joined()
            }
            for piece in pieces {
                try? await Task.sleep(for: .milliseconds(80))
                text += piece
            }
            streaming = false
        }
    }
}

#Preview("Streaming markdown") {
    MarkdownStreamingPreview()
}

#Preview("Static markdown") {
    ScrollView {
        MarkdownStreamView(
            rawMarkdown: """
            # 纯原生渲染

            正文段落，含 **bold** 与 `code`。

            > 引用块：TextKit 2 直接渲染。

            ---

            ```bash
            echo "hello"
            ```
            """
        )
        .padding(24)
        .frame(maxWidth: 720, alignment: .leading)
    }
}
#endif
