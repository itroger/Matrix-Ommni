import AgentCoreKit
import AppKit
import SwiftUI

/// Translucent vibrancy Spotlight-style floating launcher (`⌥Space` Chat / `⌥⇧Space` Code).
///
/// The transcript surface reuses the SAME WKWebView rendering component as
/// the main workbench (`MarkdownSessionWebView` + the shared markdown
/// kernel), but mounted on its own independent `MarkdownWebBridge` instance
/// injected via the SwiftUI environment — a separate WebContent process
/// and JS context, so the launcher transcript stays fully isolated.
public struct LauncherView: View {
    @Bindable var store: OmniSessionStore
    let capturedContext: PromptContext?
    let onOpenMainWindow: () -> Void
    let onDismiss: () -> Void
    /// Restores the floating panel after a modal dialog (workspace
    /// NSOpenPanel) closes — the panel stays keyable but not key while a
    /// modal runs, so it must be re-fronted without rebuilding content.
    let onPanelReveal: () -> Void

    /// Floating-panel bridge (injected by `AppDelegate.openLauncher`).
    /// Independent instance: own WKWebView, own scheme handler, own JS store.
    @Environment(MarkdownWebBridge.self) private var webBridge
    @State private var webSync = TranscriptBridgeSync()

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

            if let form = store.pendingForms.first {
                // Mirrors the main workbench: while a question form is
                // pending the web layer hides its running-question card
                // (see the `hideRunningQuestion` sync below), so the
                // answerable form must live natively beside the transcript.
                QuestionFormBanner(
                    form: form,
                    palette: palette,
                    onReply: { formId, answer in
                        Task {
                            do {
                                try await store.replyForm(formId, answer: answer)
                            } catch {
                                store.lastError = "提交回答失败：\(error.localizedDescription)"
                            }
                        }
                    },
                    onCancel: { formId in
                        Task { await store.cancelForm(formId) }
                    }
                )
                .padding(.horizontal, 16)
                .padding(.bottom, 10)
                .transition(.move(edge: .bottom).combined(with: .opacity))
            }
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
        // The launcher is an `NSHostingView` inside a borderless `NSPanel` —
        // not a SwiftUI window presentation — so `.preferredColorScheme` is a
        // no-op here. Force the scheme into the environment instead, so the
        // transcript `MarkdownSessionWebView` picks it up and pushes
        // `setTheme` to its bridge, keeping the WKWebView's markdown theme in
        // lockstep with `matrix-mac-theme` (and the native palette above).
        .environment(\.colorScheme, activeScheme)
        .preferredColorScheme(activeScheme)
        .frame(width: 720, height: 560)
        .animation(.easeOut(duration: 0.18), value: store.pendingApprovals.count)
        .animation(.easeOut(duration: 0.18), value: store.pendingForms.count)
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
            // Both modes keep their model selector inside the composer card
            // (matching the Web workbench); the header stays free of it.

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
        // The header doubles as the drag handle for the borderless panel.
        // The SwiftUI hosting tree swallows mouse events, so
        // `isMovableByWindowBackground` never sees a "background" click —
        // instead route empty-header clicks to a native drag surface.
        .background(palette.canvas.opacity(0.12).allowsHitTesting(false))
        .background(WindowDragSurface())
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

    /// Conversation surface — the SAME WKWebView rendering component the
    /// main workbench uses, driven by the launcher's independent bridge.
    /// Scrolling and sticky-bottom live inside the web layer
    /// (`SmartScroller`); the native side only feeds transcript snapshots
    /// through `TranscriptBridgeSync` and answers its intent events.
    private var transcriptArea: some View {
        Group {
            if store.transcript.isEmpty {
                ScrollView {
                    emptyState
                        .frame(maxWidth: .infinity)
                        .padding(.horizontal, 28)
                        .padding(.top, 34)
                        .padding(.bottom, 24)
                }
            } else {
                MarkdownSessionWebView(
                    onOpenLink: { url in
                        // Same guard as the main workbench: only http(s)
                        // ever reaches the system browser.
                        if let url = WebIntentGuard.browserSafeURL(url) {
                            NSWorkspace.shared.open(url)
                        }
                    },
                    onFileAction: { action, filePath, _ in
                        guard let url = WebIntentGuard.safeguardedFileURL(
                            filePath,
                            workspaceRoot: store.workspacePath,
                            forOpenInEditor: action == "openInEditor"
                        ) else {
                            return
                        }
                        if action == "openInEditor" {
                            NSWorkspace.shared.open(url)
                        } else {
                            NSWorkspace.shared.activateFileViewerSelecting([url])
                        }
                    },
                    onRegenerate: { messageId in
                        // Same contract as the main workbench's 重做.
                        guard !store.isRunning,
                              let idx = store.transcript.lastIndex(where: { $0.id == messageId }),
                              store.transcript[idx].role == .assistant else { return }
                        Task { await store.regenerateMessage(at: idx) }
                    },
                    onRecallMessage: { messageId in
                        // Same contract as the main workbench's 撤回:
                        // truncate after the prompt and refill the composer.
                        guard let idx = store.transcript.lastIndex(where: { $0.id == messageId }),
                              store.transcript[idx].role == .user else { return }
                        Task {
                            if let recalled = await store.recallMessage(at: idx) {
                                draft = recalled
                            }
                        }
                    },
                    onEditMessage: { messageId, newContent in
                        // Same contract as the main workbench's 保存并发送.
                        guard !store.isRunning,
                              let idx = store.transcript.lastIndex(where: { $0.id == messageId }),
                              store.transcript[idx].role == .user else { return }
                        Task { await store.editAndResendMessage(at: idx, newContent: newContent) }
                    }
                )
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .onAppear {
                    // Full snapshot on (re)mount — covers new sessions and
                    // the empty → transcript transition. The bridge buffers
                    // until JS reports `ready`, so a cold start (first ⌥Space
                    // press) is race-free.
                    webSync.sync(store.transcript, bridge: webBridge,
                                 hideRunningQuestion: !store.pendingForms.isEmpty)
                }
                .onChange(of: store.transcript) { _, entries in
                    webSync.sync(entries, bridge: webBridge,
                                 hideRunningQuestion: !store.pendingForms.isEmpty)
                }
                .onChange(of: store.pendingForms.count) { _, _ in
                    webSync.sync(store.transcript, bridge: webBridge,
                                 hideRunningQuestion: !store.pendingForms.isEmpty)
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
            composerCard
            launcherHintRow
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

    /// Both modes mount the exact same full composer card as the main
    /// workbench (chat: stacked card with attachments + model picker +
    /// status strip; code: workspace picker + model picker + status strip).
    private var composerCard: some View {
        let pickWorkspace: (() -> Void)? = store.mode == .code
            ? { pickWorkspaceDirectory() }
            : nil
        return ClaudeComposerCard(
            store: store,
            draft: $draft,
            palette: palette,
            isDark: activeScheme == .dark,
            isHero: store.transcript.isEmpty,
            onSubmit: submit,
            onPickWorkspace: pickWorkspace,
            onModalReveal: onPanelReveal
        )
    }

    private var launcherHintRow: some View {
        HStack(spacing: 5) {
            Circle()
                .fill(store.isRunning ? accent : palette.sage)
                .frame(width: 5, height: 5)
            Text(store.isRunning ? "正在生成 · Esc 中断 · 可随时停止" : (store.mode == .code ? "OpenCode 工作区" : "本地与云端模型"))
            Spacer()
            // Send / newline hints live in the composer's status strip;
            // only the panel-level escape affordance stays here.
            Text("esc 收起")
        }
        .font(.system(size: 10))
        .foregroundStyle(palette.inkDim)
        .padding(.horizontal, 5)
    }

    /// Same directory picker as the main workbench: NSOpenPanel updates
    /// the store and persists the workspace onto the active code session,
    /// so the floating launcher stays in lockstep with the workbench.
    private func pickWorkspaceDirectory() {
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.allowsMultipleSelection = false
        panel.prompt = "选择项目目录"
        if !store.workspacePath.isEmpty {
            panel.directoryURL = URL(fileURLWithPath: store.workspacePath)
        }
        if panel.runModal() == .OK, let url = panel.url {
            let path = url.path
            store.workspacePath = path
            if let active = store.activeSession, active.mode == .code {
                Task {
                    _ = try? await store.client.updateSessionWorkspace(sessionId: active.id, workspacePath: path)
                }
            }
        }
        // The modal session stole key focus from the panel (which stayed
        // on screen); bring the launcher back to key so typing resumes
        // without a click.
        onPanelReveal()
    }

    private func submit(text: String, attachments: [ChatAttachment]) {
        guard !text.isEmpty || !attachments.isEmpty else { return }
        Task {
            await store.sendPrompt(text, context: capturedContext, attachments: attachments.isEmpty ? nil : attachments)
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

/// Invisible native drag surface for the borderless launcher panel.
///
/// `FloatingPanelController` sets `isMovableByWindowBackground = true`, but
/// the panel's entire frame is covered by the `NSHostingView` SwiftUI tree,
/// which consumes every mouse event — so the window never receives a
/// "background" click to act on. A click on this plain `NSView` instead
/// starts an AppKit drag session (`performDrag(with:)`), which moves the
/// panel for as long as the button is held.
private struct WindowDragSurface: NSViewRepresentable {
    final class DragView: NSView {
        override func mouseDown(with event: NSEvent) {
            window?.performDrag(with: event)
        }
    }

    func makeNSView(context: Context) -> NSView { DragView() }
    func updateNSView(_ nsView: NSView, context: Context) {}
}
