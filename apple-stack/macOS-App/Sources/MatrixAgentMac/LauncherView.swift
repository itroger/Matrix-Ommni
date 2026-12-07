import AgentCoreKit
import AppKit
import SwiftUI

/// Translucent vibrancy Spotlight-style floating launcher (`⌥Space` Chat / `⌥⇧Space` Code).
public struct LauncherView: View {
    @Bindable var store: OmniSessionStore
    let capturedContext: PromptContext?
    let onOpenMainWindow: () -> Void
    let onDismiss: () -> Void

    @AppStorage("matrix-mac-theme") private var preferredTheme: String = "dark"
    @State private var draft: String = ""
    @State private var hoveredPrompt: String?

    private var activeScheme: ColorScheme {
        preferredTheme == "light" ? .light : .dark
    }

    private var palette: ClaudePalette {
        ClaudePalette.forScheme(activeScheme)
    }

    private var accent: Color {
        store.mode == .code ? palette.amber : palette.terracotta
    }

    private var suggestions: [(icon: String, title: String, prompt: String)] {
        if store.mode == .code {
            return [
                ("magnifyingglass", "理解项目", "分析当前项目的结构，并说明主要模块如何协作"),
                ("ladybug", "排查问题", "检查当前项目中的潜在问题，并给出修复建议"),
                ("sparkles", "改进代码", "审查当前项目的代码质量，提出最值得优先做的改进")
            ]
        }
        return [
            ("lightbulb", "头脑风暴", "帮我就一个想法进行头脑风暴，并提出三个不同方向"),
            ("text.alignleft", "整理文字", "帮我整理一段文字，让表达更清晰、简洁、有重点"),
            ("checklist", "制定计划", "帮我制定一份可执行的计划，并拆解成清晰的步骤")
        ]
    }

    public var body: some View {
        VStack(spacing: 0) {
            headerBar
            transcriptArea

            if let approval = store.pendingApprovals.first {
                approvalBanner(approval)
                    .padding(.horizontal, 16)
                    .padding(.bottom, 10)
                    .transition(.move(edge: .bottom).combined(with: .opacity))
            }
            if let errorText = store.lastError, !errorText.isEmpty {
                errorBanner(errorText)
                    .padding(.horizontal, 16)
                    .padding(.bottom, 10)
                    .transition(.move(edge: .bottom).combined(with: .opacity))
            }

            composerSection
        }
        .background(
            LinearGradient(
                colors: [palette.canvas.opacity(0.18), Color.clear],
                startPoint: .top,
                endPoint: .bottom
            )
        )
        .overlay(
            RoundedRectangle(cornerRadius: 20, style: .continuous)
                .strokeBorder(
                    LinearGradient(
                        colors: [
                            .white.opacity(activeScheme == .dark ? 0.16 : 0.5),
                            palette.border.opacity(0.55)
                        ],
                        startPoint: .top,
                        endPoint: .bottom
                    ),
                    lineWidth: 1
                )
        )
        .clipShape(RoundedRectangle(cornerRadius: 20, style: .continuous))
        .preferredColorScheme(activeScheme)
        .frame(width: 720, height: 560)
        .animation(.easeOut(duration: 0.18), value: store.pendingApprovals.count)
        .animation(.easeOut(duration: 0.18), value: store.lastError)
        .animation(.easeInOut(duration: 0.18), value: store.mode)
    }

    private var headerBar: some View {
        HStack(spacing: 10) {
            HStack(spacing: 8) {
                MatrixLogoView(size: 18, ink: palette.ink, accent: accent)
                Text("MATRIX")
                    .font(.system(size: 11, weight: .semibold, design: .monospaced))
                    .tracking(2)
                    .foregroundStyle(palette.ink)
            }
            .accessibilityElement(children: .combine)
            .accessibilityLabel("Matrix Agent")

            Picker("模式", selection: Binding(
                get: { store.mode },
                set: { store.switchMode($0) }
            )) {
                Label("Chat", systemImage: "bubble.left.and.bubble.right").tag(InteractionMode.chat)
                Label("Code", systemImage: "chevron.left.forwardslash.chevron.right").tag(InteractionMode.code)
            }
            .pickerStyle(.segmented)
            .labelsHidden()
            .frame(width: 140)

            if let app = capturedContext?.activeApp {
                contextBadge(app)
            }

            Spacer(minLength: 8)
            ClaudeModelPickerButton(store: store, palette: palette, compact: true)

            HStack(spacing: 2) {
                headerButton("square.and.pencil", help: "新建对话") {
                    store.startNewSession()
                }
                headerButton("arrow.up.left.and.arrow.down.right", help: "在主窗口打开", action: onOpenMainWindow)
                headerButton("xmark", help: "收起 (Esc)", action: onDismiss)
            }
        }
        .padding(.horizontal, 16)
        .frame(height: 54)
        .background(palette.canvas.opacity(0.12))
        .overlay(alignment: .bottom) {
            Rectangle()
                .fill(palette.border.opacity(0.7))
                .frame(height: 1)
        }
    }

    private func contextBadge(_ app: String) -> some View {
        HStack(spacing: 5) {
            Image(systemName: "app.fill")
                .font(.system(size: 9))
            Text(app)
                .lineLimit(1)
        }
        .font(.system(size: 10.5, weight: .medium))
        .foregroundStyle(palette.inkMuted)
        .padding(.horizontal, 8)
        .frame(height: 24)
        .background(palette.surface.opacity(0.6), in: Capsule())
        .overlay(Capsule().strokeBorder(palette.border.opacity(0.8), lineWidth: 0.7))
        .frame(maxWidth: 130)
        .help("上下文来自 \(app)")
    }

    private func headerButton(_ icon: String, help: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: icon)
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(palette.inkMuted)
                .frame(width: 28, height: 28)
                .background(palette.surfaceHover.opacity(0.001), in: RoundedRectangle(cornerRadius: 8))
        }
        .buttonStyle(LauncherHeaderButtonStyle(palette: palette))
        .help(help)
        .accessibilityLabel(help)
    }

    private var transcriptArea: some View {
        ScrollViewReader { proxy in
            ScrollView {
                if store.transcript.isEmpty {
                    emptyState
                        .frame(maxWidth: .infinity)
                        .padding(.horizontal, 28)
                        .padding(.top, 34)
                        .padding(.bottom, 24)
                        .transition(.opacity)
                } else {
                    LazyVStack(alignment: .leading, spacing: 18) {
                        ForEach(store.transcript) { entry in
                            entryRow(entry)
                        }
                        if store.isRunning {
                            HStack(spacing: 7) {
                                PulsingDots(color: accent)
                                Text("正在思考")
                                    .font(.system(size: 11.5))
                                    .foregroundStyle(palette.inkDim)
                            }
                            .padding(.leading, 4)
                        }
                        Color.clear.frame(height: 1).id("bottom")
                    }
                    .padding(.horizontal, 20)
                    .padding(.vertical, 18)
                }
            }
            .scrollIndicators(.automatic)
            .onChange(of: store.transcript.last?.content) { _, _ in
                proxy.scrollTo("bottom", anchor: .bottom)
            }
            .onChange(of: store.transcript.count) { _, _ in
                withAnimation(.easeOut(duration: 0.18)) {
                    proxy.scrollTo("bottom", anchor: .bottom)
                }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private var emptyState: some View {
        VStack(spacing: 0) {
            ZStack {
                Circle()
                    .fill(accent.opacity(0.09))
                    .frame(width: 58, height: 58)
                MatrixLogoView(size: 30, ink: palette.ink, accent: accent)
            }
            .padding(.bottom, 13)

            Text(store.mode == .code ? "接下来，构建什么？" : "今天想聊点什么？")
                .font(.system(size: 24, weight: .medium, design: .serif))
                .foregroundStyle(palette.ink)

            Text(store.mode == .code ? "从当前工作区出发，分析、编写并改进代码" : "随时提问，或从一个灵感开始")
                .font(.system(size: 12.5))
                .foregroundStyle(palette.inkDim)
                .padding(.top, 6)

            HStack(spacing: 8) {
                ForEach(suggestions, id: \.title) { suggestion in
                    Button {
                        draft = suggestion.prompt
                    } label: {
                        VStack(alignment: .leading, spacing: 9) {
                            Image(systemName: suggestion.icon)
                                .font(.system(size: 13, weight: .medium))
                                .foregroundStyle(accent)
                            Text(suggestion.title)
                                .font(.system(size: 12, weight: .medium))
                                .foregroundStyle(palette.inkMuted)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 11)
                        .background(
                            hoveredPrompt == suggestion.title ? palette.surfaceHover : palette.surface.opacity(0.55),
                            in: RoundedRectangle(cornerRadius: 12, style: .continuous)
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: 12, style: .continuous)
                                .strokeBorder(
                                    hoveredPrompt == suggestion.title ? accent.opacity(0.35) : palette.border.opacity(0.8),
                                    lineWidth: 1
                                )
                        )
                        .contentShape(RoundedRectangle(cornerRadius: 12))
                    }
                    .buttonStyle(.wideHitPlain)
                    .onHover { hovering in
                        hoveredPrompt = hovering ? suggestion.title : (hoveredPrompt == suggestion.title ? nil : hoveredPrompt)
                    }
                    .help(suggestion.prompt)
                }
            }
            .padding(.top, 26)
        }
    }

    @ViewBuilder
    private func entryRow(_ entry: TranscriptEntry) -> some View {
        if entry.role == .user {
            HStack {
                Spacer(minLength: 72)
                Text(entry.content)
                    .font(.system(size: 13.5))
                    .foregroundStyle(palette.ink)
                    .textSelection(.enabled)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 10)
                    .background(accent.opacity(0.13), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 16, style: .continuous)
                            .strokeBorder(accent.opacity(0.13), lineWidth: 1)
                    )
            }
        } else {
            VStack(alignment: .leading, spacing: 8) {
                if !entry.tools.isEmpty {
                    VStack(alignment: .leading, spacing: 5) {
                        ForEach(entry.tools) { tool in
                            HStack(spacing: 7) {
                                Image(
                                    systemName: tool.status == .running
                                        ? "gearshape.2"
                                        : (tool.status == .success ? "checkmark.circle.fill" : "xmark.circle.fill")
                                )
                                .font(.system(size: 11))
                                .foregroundStyle(tool.status == .error ? palette.crimson : (tool.status == .success ? palette.sage : palette.inkDim))
                                Text(tool.toolName)
                                    .font(.system(size: 11, design: .monospaced))
                                    .foregroundStyle(palette.inkMuted)
                                if tool.status == .running {
                                    PulsingDots(color: accent)
                                }
                            }
                            .padding(.horizontal, 9)
                            .padding(.vertical, 5)
                            .background(palette.surface.opacity(0.45), in: RoundedRectangle(cornerRadius: 7))
                        }
                    }
                }
                if !entry.content.isEmpty {
                    MarkdownStreamView(
                        rawMarkdown: entry.content,
                        isStreaming: entry.streaming,
                        theme: MarkdownTheme(
                            baseFontSize: 14,
                            accentColor: accent,
                            inlineCodeColor: accent,
                            inlineCodeBackground: palette.sidebar.opacity(0.8),
                            tableStripeBackground: palette.sidebar.opacity(0.55),
                            blockBorderColor: palette.border,
                            mutedColor: palette.inkDim
                        )
                    )
                } else if entry.streaming && entry.tools.isEmpty {
                    HStack(spacing: 6) {
                        PulsingDots(color: accent)
                        Text("正在生成…")
                            .font(.system(size: 12))
                            .foregroundStyle(palette.inkMuted)
                    }
                }
                if let error = entry.error {
                    Label(error, systemImage: "exclamationmark.circle.fill")
                        .font(.system(size: 12))
                        .foregroundStyle(palette.crimson)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private func approvalBanner(_ request: ApprovalRequest) -> some View {
        HStack(spacing: 10) {
            Image(systemName: "exclamationmark.shield.fill")
                .foregroundStyle(palette.amber)
            VStack(alignment: .leading, spacing: 2) {
                Text("需要审批 · \(request.toolName)")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(palette.ink)
                Text(request.summary)
                    .font(.system(size: 11))
                    .foregroundStyle(palette.inkMuted)
                    .lineLimit(2)
            }
            Spacer(minLength: 8)
            Button("拒绝") {
                Task { await store.replyApproval(request.id, decision: .deny) }
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
            Button("允许一次") {
                Task { await store.replyApproval(request.id, decision: .approveOnce) }
            }
            .buttonStyle(.borderedProminent)
            .tint(palette.amber)
            .controlSize(.small)
        }
        .padding(12)
        .background(palette.amber.opacity(0.1), in: RoundedRectangle(cornerRadius: 12))
        .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(palette.amber.opacity(0.25), lineWidth: 1))
    }

    private func errorBanner(_ errorText: String) -> some View {
        HStack(spacing: 9) {
            Image(systemName: "exclamationmark.triangle.fill")
                .foregroundStyle(palette.crimson)
            Text(errorText)
                .font(.system(size: 11.5))
                .foregroundStyle(palette.inkMuted)
                .lineLimit(2)
            Spacer(minLength: 8)
            Button { store.lastError = nil } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(palette.inkDim)
                    .frame(width: 24, height: 24)
            }
            .buttonStyle(.wideHitPlain)
            .accessibilityLabel("关闭错误提示")
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 9)
        .background(palette.crimson.opacity(0.09), in: RoundedRectangle(cornerRadius: 12))
        .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(palette.crimson.opacity(0.2), lineWidth: 1))
    }

    private var composerSection: some View {
        VStack(spacing: 7) {
            ClaudeComposerCard(
                store: store,
                draft: $draft,
                palette: palette,
                isDark: activeScheme == .dark,
                compact: true,
                onSubmit: submit
            )

            HStack(spacing: 5) {
                Circle()
                    .fill(store.isRunning ? accent : palette.sage)
                    .frame(width: 5, height: 5)
                Text(store.isRunning ? "正在生成 · 可随时中断" : (store.mode == .code ? "OpenCode 工作区" : "本地与云端模型"))
                Spacer()
                Text("↵ 发送")
                Text("·")
                Text("⇧↵ 换行")
                Text("·")
                Text("esc 收起")
            }
            .font(.system(size: 10))
            .foregroundStyle(palette.inkDim)
            .padding(.horizontal, 5)
        }
        .padding(.horizontal, 16)
        .padding(.top, 12)
        .padding(.bottom, 11)
        .background(palette.canvas.opacity(0.18))
        .overlay(alignment: .top) {
            Rectangle()
                .fill(palette.border.opacity(0.65))
                .frame(height: 1)
        }
    }

    private func submit() {
        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        draft = ""
        Task {
            await store.sendPrompt(text, context: capturedContext)
        }
    }
}

private struct LauncherHeaderButtonStyle: ButtonStyle {
    let palette: ClaudePalette
    @State private var isHovered = false

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .background(
                (isHovered || configuration.isPressed) ? palette.surfaceHover : Color.clear,
                in: RoundedRectangle(cornerRadius: 8)
            )
            .scaleEffect(configuration.isPressed ? 0.94 : 1)
            .onHover { isHovered = $0 }
            .animation(.easeOut(duration: 0.12), value: isHovered)
    }
}
