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

    private var activeScheme: ColorScheme {
        preferredTheme == "light" ? .light : .dark
    }

    private var palette: ClaudePalette {
        ClaudePalette.forScheme(activeScheme)
    }

    private var accent: Color {
        store.mode == .code ? palette.amber : palette.terracotta
    }

    /// Same home-page quick prompts as the main workbench
    /// (`MainWorkbenchView.quickPrompts`) so the launcher's empty state
    /// stays consistent with the main window, including the click
    /// behavior: they send immediately instead of prefilling the draft.
    private let quickPrompts: [(label: String, prompt: String, mode: InteractionMode)] = [
        ("今日日程与备忘", "帮我查看今天的日历日程，并整理需要优先处理的事项", .chat),
        ("打开 Chrome 搜索", "打开 Chrome 搜索 OpenCode 2.0 最新特性", .chat),
        ("分析当前项目", "分析当前项目", .code),
        ("检查 Git 变更", "检查当前工作区的 Git 状态与最近提交", .code)
    ]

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

            // Mirrors the main workbench: while the transcript is empty the
            // composer lives centered inside the hero home page
            // (`emptyState`), so no bottom composer strip is mounted — it
            // only appears once a session has messages, matching
            // `MainWorkbenchView.mainStage`.
            if !store.transcript.isEmpty {
                composerSection
            }
        }
        // One continuous surface for the whole panel interior — the same
        // `canvas` tint the composer strip uses, applied flat across the
        // entire content area. The webview page background is transparent
        // (bridge `translucentBackground`), so the streaming transcript
        // sits on this exact color and reads seamless with the composer
        // below it — no divider, no gradient step.
        .background(palette.canvas.opacity(0.18))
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
                emptyState
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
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

    /// Home page — mirrors the main workbench's `centeredHeroView`
    /// (`WorkbenchHeroView`) so the floating launcher's code/chat empty
    /// state stays visually identical to the main window: flat logo +
    /// serif title row, mode subtitle, centered hero composer, and the
    /// same quick-prompt capsules (click = send immediately, not
    /// prefill). Quick prompts still route through `submit` so the
    /// launcher keeps its captured front-app context.
    private var emptyState: some View {
        VStack(spacing: 22) {
            Spacer()

            VStack(spacing: 8) {
                HStack(spacing: 12) {
                    MatrixLogoView(size: 34, ink: palette.ink, accent: palette.terracotta)
                    Text(store.mode == .code ? "准备好开始编码了吗？" : "今天想聊点什么？")
                        .font(.system(size: 30, weight: .regular, design: .serif))
                        .foregroundStyle(palette.ink)
                }
                Text(
                    store.mode == .code
                        ? "Code 模式 · OpenCode 2.x 与本地工作区工具链"
                        : "Chat 模式 · Apple Silicon MLX 与 DeepSeek 直连统一路由"
                )
                .font(.system(size: 13))
                .foregroundStyle(palette.inkDim)
            }

            composerCard
                .frame(maxWidth: 680)
                .padding(.horizontal, 24)

            HStack(spacing: 8) {
                ForEach(quickPrompts.filter { $0.mode == store.mode }, id: \.label) { item in
                    Button {
                        submit(text: item.prompt, attachments: [])
                    } label: {
                        Text(item.label)
                            .font(.system(size: 12))
                            .foregroundStyle(palette.inkMuted)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 6)
                            .background(palette.surface, in: Capsule())
                            .overlay(Capsule().strokeBorder(palette.border, lineWidth: 1))
                    }
                    .buttonStyle(.wideHitPlain)
                }
            }

            Spacer()
            Spacer()
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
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
        }
        .padding(.horizontal, 16)
        .padding(.top, 12)
        .padding(.bottom, 11)
        // No divider and no extra background here: the panel interior is
        // one flat `canvas` surface (see the body background), so the
        // composer blends into the (transparent) transcript area above.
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
