import AgentCoreKit
import AppKit
import SwiftUI

/// Claude Quick-Entry style floating `NSPanel` launcher (`⌥Space` Chat / `⌥⇧Space` Code).
public struct LauncherView: View {
    @Bindable var store: OmniSessionStore
    let capturedContext: PromptContext?
    let onOpenMainWindow: () -> Void
    let onDismiss: () -> Void

    @AppStorage("matrix-mac-theme") private var preferredTheme: String = "dark"
    @State private var draft: String = ""
    @State private var copiedId: String?
    @FocusState private var inputFocused: Bool

    private var activeScheme: ColorScheme {
        preferredTheme == "light" ? .light : .dark
    }

    private var palette: ClaudePalette {
        ClaudePalette.forScheme(activeScheme)
    }

    public var body: some View {
        VStack(spacing: 0) {
            headerBar
            Rectangle().fill(palette.border.opacity(0.8)).frame(height: 1)
            transcriptArea
            if let approval = store.pendingApprovals.first {
                approvalBanner(approval)
            }
            if let errorText = store.lastError, !errorText.isEmpty {
                errorBanner(errorText)
            }
            Rectangle().fill(palette.border.opacity(0.8)).frame(height: 1)
            composerBar
        }
        .background(palette.canvas.opacity(0.95))
        .foregroundStyle(palette.ink)
        .overlay(
            RoundedRectangle(cornerRadius: 18)
                .strokeBorder(palette.borderStrong.opacity(0.75), lineWidth: 1)
        )
        .clipShape(RoundedRectangle(cornerRadius: 18))
        .preferredColorScheme(activeScheme)
        .frame(minWidth: 700, minHeight: 520)
        .onAppear { inputFocused = true }
    }

    private var headerBar: some View {
        HStack(spacing: 10) {
            HStack(spacing: 7) {
                MatrixLogoView(size: 18, ink: palette.ink, accent: palette.terracotta)
                Text("MATRIX")
                    .font(.system(size: 11.5, weight: .semibold, design: .monospaced))
                    .tracking(2.2)
                    .foregroundStyle(palette.ink)
            }

            // Compact Claude-style Chat | Code Pill
            HStack(spacing: 2) {
                quickModeButton(.chat, label: "Chat")
                quickModeButton(.code, label: "Code")
            }
            .padding(2)
            .background(palette.sidebar, in: RoundedRectangle(cornerRadius: 9))
            .overlay(RoundedRectangle(cornerRadius: 9).strokeBorder(palette.border, lineWidth: 1))

            if let app = capturedContext?.activeApp {
                HStack(spacing: 4) {
                    Image(systemName: "app.badge")
                        .font(.system(size: 10))
                    Text(app)
                        .lineLimit(1)
                }
                .font(.system(size: 11))
                .foregroundStyle(palette.inkMuted)
                .padding(.horizontal, 8)
                .padding(.vertical, 3)
                .background(palette.surface, in: Capsule())
                .overlay(Capsule().strokeBorder(palette.border, lineWidth: 1))
            }

            Spacer()

            // Compact Model Selector
            Menu {
                ForEach([ModelTier.auto, .local, .cloudFast], id: \.self) { tier in
                    Button {
                        store.currentModelTier = tier
                    } label: {
                        HStack {
                            Text("\(tier.displayTitle(for: store.mode)) · \(tier.sourceBadge)")
                            if store.currentModelTier == tier {
                                Image(systemName: "checkmark")
                            }
                        }
                    }
                }
            } label: {
                HStack(spacing: 4) {
                    Text(store.currentModelTier.displayTitle(for: store.mode))
                        .font(.system(size: 11.5, weight: .medium))
                        .foregroundStyle(palette.ink)
                    Text(store.currentModelTier.sourceBadge)
                        .font(.system(size: 9.5, design: .monospaced))
                        .foregroundStyle(palette.inkDim)
                }
                .padding(.horizontal, 8)
                .padding(.vertical, 4)
                .background(palette.surface, in: RoundedRectangle(cornerRadius: 8))
                .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(palette.border, lineWidth: 1))
            }
            .menuStyle(.borderlessButton)
            .menuIndicator(.hidden)

            Button {
                store.startNewSession()
                inputFocused = true
            } label: {
                Image(systemName: "square.and.pencil")
                    .font(.system(size: 12.5))
                    .foregroundStyle(palette.inkMuted)
                    .frame(width: 24, height: 24)
            }
            .buttonStyle(.plain)
            .help("新建对话")

            Button(action: onOpenMainWindow) {
                Image(systemName: "arrow.up.left.and.arrow.down.right")
                    .font(.system(size: 11.5))
                    .foregroundStyle(palette.inkMuted)
                    .frame(width: 24, height: 24)
            }
            .buttonStyle(.plain)
            .help("在主窗口打开")

            Button(action: onDismiss) {
                Image(systemName: "xmark")
                    .font(.system(size: 11.5))
                    .foregroundStyle(palette.inkDim)
                    .frame(width: 24, height: 24)
            }
            .buttonStyle(.plain)
            .help("关闭 (Esc)")
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
        .background(palette.sidebar.opacity(0.85))
    }

    private func quickModeButton(_ target: InteractionMode, label: String) -> some View {
        let active = store.mode == target
        return Button {
            store.switchMode(target)
        } label: {
            Text(label)
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(active ? (target == .code ? palette.amber : palette.terracotta) : palette.inkDim)
                .padding(.horizontal, 9)
                .padding(.vertical, 3.5)
                .background(active ? palette.surface : Color.clear, in: RoundedRectangle(cornerRadius: 7))
        }
        .buttonStyle(.plain)
    }

    private var transcriptArea: some View {
        ScrollViewReader { proxy in
            ScrollView {
                if store.transcript.isEmpty {
                    VStack(spacing: 10) {
                        Spacer(minLength: 96)
                        HStack(spacing: 10) {
                            MatrixLogoView(size: 26, ink: palette.ink, accent: palette.terracotta)
                            Text(store.mode == .code ? "准备好开始编码了吗？" : "今天想聊点什么？")
                                .font(.system(size: 24, weight: .regular, design: .serif))
                                .foregroundStyle(palette.ink)
                        }
                        Text(
                            store.mode == .code
                                ? "Code 模式 · OpenCode 2.x 与工作区工具链"
                                : "Chat 模式 · 本地 MLX 与 Vercel AI Gateway 统一路由"
                        )
                        .font(.system(size: 12))
                        .foregroundStyle(palette.inkDim)
                    }
                    .frame(maxWidth: .infinity)
                } else {
                    LazyVStack(alignment: .leading, spacing: 14) {
                        ForEach(store.transcript) { entry in
                            entryRow(entry)
                        }
                        Color.clear.frame(height: 1).id("bottom")
                    }
                    .padding(16)
                }
            }
            .onChange(of: store.transcript.last?.content) { _, _ in
                proxy.scrollTo("bottom", anchor: .bottom)
            }
            .onChange(of: store.transcript.count) { _, _ in
                withAnimation(.easeOut(duration: 0.15)) {
                    proxy.scrollTo("bottom", anchor: .bottom)
                }
            }
        }
    }

    @ViewBuilder
    private func entryRow(_ entry: TranscriptEntry) -> some View {
        if entry.role == .user {
            HStack {
                Spacer(minLength: 64)
                Text(entry.content)
                    .textSelection(.enabled)
                    .font(.system(size: 14))
                    .foregroundStyle(palette.ink)
                    .padding(.horizontal, 13)
                    .padding(.vertical, 8)
                    .background(palette.surfaceHover, in: RoundedRectangle(cornerRadius: 14))
                    .overlay(RoundedRectangle(cornerRadius: 14).strokeBorder(palette.border, lineWidth: 1))
            }
        } else {
            HStack(alignment: .top, spacing: 10) {
                MatrixLogoView(size: 17, ink: palette.ink, accent: palette.terracotta)
                    .padding(.top, 2)

                VStack(alignment: .leading, spacing: 6) {
                    if !entry.reasoning.isEmpty {
                        DisclosureGroup(entry.streaming ? "正在思考..." : "思考过程") {
                            Text(entry.reasoning)
                                .font(.system(size: 11.5))
                                .foregroundStyle(palette.inkMuted)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .padding(.top, 3)
                        }
                        .font(.system(size: 11.5, weight: .medium))
                        .foregroundStyle(palette.inkDim)
                    }

                    if !entry.tools.isEmpty {
                        ForEach(entry.tools) { tool in
                            HStack(spacing: 5) {
                                Image(
                                    systemName: tool.status == .running
                                        ? "gearshape.2"
                                        : (tool.status == .success ? "checkmark.circle.fill" : "xmark.circle.fill")
                                )
                                .font(.system(size: 10.5))
                                .foregroundStyle(tool.status == .error ? palette.crimson : palette.sage)
                                Text(tool.toolName)
                                    .font(.system(size: 11, design: .monospaced))
                                    .foregroundStyle(palette.inkMuted)
                            }
                        }
                    }

                    if !entry.content.isEmpty {
                        if let attributed = try? AttributedString(
                            markdown: entry.content,
                            options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)
                        ) {
                            Text(attributed)
                                .textSelection(.enabled)
                                .font(.system(size: 14))
                                .lineSpacing(4)
                                .foregroundStyle(palette.ink)
                        } else {
                            Text(entry.content)
                                .textSelection(.enabled)
                                .font(.system(size: 14))
                                .lineSpacing(4)
                                .foregroundStyle(palette.ink)
                        }
                    }

                    if let error = entry.error {
                        Text("✗ \(error)")
                            .font(.system(size: 11.5, design: .monospaced))
                            .foregroundStyle(palette.crimson)
                    }

                    if !entry.streaming, !entry.content.isEmpty {
                        Button {
                            NSPasteboard.general.clearContents()
                            NSPasteboard.general.setString(entry.content, forType: .string)
                            copiedId = entry.id
                            Task {
                                try? await Task.sleep(nanoseconds: 1_400_000_000)
                                if copiedId == entry.id { copiedId = nil }
                            }
                        } label: {
                            Image(systemName: copiedId == entry.id ? "checkmark" : "doc.on.doc")
                                .font(.system(size: 11))
                                .foregroundStyle(copiedId == entry.id ? palette.sage : palette.inkDim)
                                .frame(width: 22, height: 22)
                        }
                        .buttonStyle(.plain)
                        .help("复制")
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
    }

    private func approvalBanner(_ request: ApprovalRequest) -> some View {
        HStack(spacing: 10) {
            Image(systemName: "exclamationmark.shield.fill")
                .foregroundStyle(palette.amber)
            VStack(alignment: .leading, spacing: 2) {
                Text("需要审批 · \(request.toolName)")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(palette.ink)
                Text(request.summary)
                    .font(.caption2)
                    .foregroundStyle(palette.inkMuted)
                    .lineLimit(2)
            }
            Spacer()
            Button("拒绝") {
                Task { await store.replyApproval(request.id, decision: .deny) }
            }
            .buttonStyle(.bordered)
            Button("允许一次") {
                Task { await store.replyApproval(request.id, decision: .approveOnce) }
            }
            .buttonStyle(.borderedProminent)
            .tint(palette.terracotta)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 9)
        .background(palette.amber.opacity(0.12))
    }

    private func errorBanner(_ errorText: String) -> some View {
        HStack(spacing: 8) {
            Image(systemName: "exclamationmark.triangle.fill")
                .foregroundStyle(palette.crimson)
            Text(errorText)
                .font(.caption)
                .foregroundStyle(palette.crimson)
                .lineLimit(2)
            Spacer()
            Button { store.lastError = nil } label: {
                Image(systemName: "xmark")
                    .font(.caption2)
                    .foregroundStyle(palette.inkDim)
            }
            .buttonStyle(.plain)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .background(palette.crimson.opacity(0.1))
    }

    private var composerBar: some View {
        VStack(spacing: 6) {
            HStack(alignment: .bottom, spacing: 10) {
                TextField(
                    store.mode == .code ? "描述编码任务..." : "有什么可以帮你的？",
                    text: $draft,
                    axis: .vertical
                )
                .textFieldStyle(.plain)
                .font(.system(size: 14))
                .foregroundStyle(palette.ink)
                .lineLimit(1...5)
                .focused($inputFocused)
                .onSubmit { submit() }
                .padding(.vertical, 4)

                if store.isRunning {
                    Button {
                        Task { await store.abortGeneration() }
                    } label: {
                        Image(systemName: "stop.fill")
                            .font(.system(size: 10.5))
                            .foregroundStyle(palette.crimson)
                            .frame(width: 28, height: 28)
                            .background(palette.crimson.opacity(0.16), in: RoundedRectangle(cornerRadius: 9))
                    }
                    .buttonStyle(.plain)
                } else {
                    let canSend = !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    Button(action: submit) {
                        Image(systemName: "arrow.up")
                            .font(.system(size: 12, weight: .semibold))
                            .foregroundStyle(canSend ? .white : palette.inkDim)
                            .frame(width: 28, height: 28)
                            .background(
                                canSend
                                    ? (store.mode == .code ? palette.amber : palette.terracotta)
                                    : palette.surfaceHover,
                                in: RoundedRectangle(cornerRadius: 9)
                            )
                    }
                    .buttonStyle(.plain)
                    .disabled(!canSend)
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .background(palette.surface, in: RoundedRectangle(cornerRadius: 14))
            .overlay(
                RoundedRectangle(cornerRadius: 14)
                    .strokeBorder(store.mode == .code ? palette.amber.opacity(0.45) : palette.border, lineWidth: 1)
            )

            HStack {
                Text("↵ 发送 · ⇧↵ 换行 · Esc 收起")
                Spacer()
                Text(store.connectionState == .connected ? "● 已连接" : "○ 连接中")
                    .foregroundStyle(store.connectionState == .connected ? palette.sage : palette.amber)
            }
            .font(.system(size: 10, design: .monospaced))
            .foregroundStyle(palette.inkDim)
            .padding(.horizontal, 4)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .background(palette.sidebar.opacity(0.65))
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
