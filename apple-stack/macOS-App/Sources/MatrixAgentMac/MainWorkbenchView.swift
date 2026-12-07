import AgentCoreKit
import AppKit
import SwiftUI

/// Full macOS Desktop Workbench Window aligned with Claude Desktop / Claude Code:
/// - Warm Parchment Light & Warm Obsidian Dark dual theme (with quick toggle)
/// - Left sidebar: Chat | Code isolated switcher, search, time-grouped history with single `⋯` menu
/// - Center stage: Centered hero + floating composer when empty; streaming transcript when active
/// - User prompt: Copy / Recall / Inline Edit & Resend
/// - Assistant turn: Collapsible reasoning, tool status pills, metadata above bottom-left Copy / Regenerate
/// - Differentiated Composer: Chat single-row pill vs Code multi-line workspace + NSOpenPanel directory picker
public struct MainWorkbenchView: View {
    @Bindable var store: OmniSessionStore

    @AppStorage("matrix-mac-theme") private var preferredTheme: String = "dark"
    @State var sidebarVisible = true
    @State private var inspectorVisible = false
    @State private var inspectorTab: MastraInspectorTab = .memory
    @State private var codeInspectorVisible = false
    @State private var codeInspectorTab: CodeInspectorTab = .diffs
    @State var searchQuery = ""
    @State var draft = ""
    @State var hoveredSessionId: String?

    @State var renamingSession: OmniSession?
    @State var renameText = ""
    @State var deleteTarget: OmniSession?
    @FocusState var inputFocused: Bool

    /// Scene-level WKWebView bridge injected by `MatrixAgentMacApp`.
    /// Renders the whole conversation stream with the shared web kernel so
    /// the macOS transcript stays pixel-identical to the Web workbench.
    @Environment(MarkdownWebBridge.self) private var webBridge
    @State private var webSync = TranscriptBridgeSync()

    private var activeScheme: ColorScheme {
        preferredTheme == "light" ? .light : .dark
    }

    var palette: ClaudePalette {
        ClaudePalette.forScheme(activeScheme)
    }

    let quickPrompts: [(label: String, prompt: String, mode: InteractionMode)] = [
        ("今日日程与备忘", "帮我查看今天的日历日程，并整理需要优先处理的事项", .chat),
        ("打开 Chrome 搜索", "打开 Chrome 搜索 OpenCode 2.0 最新特性", .chat),
        ("分析当前项目", "分析当前项目", .code),
        ("检查 Git 变更", "检查当前工作区的 Git 状态与最近提交", .code)
    ]

    public var body: some View {
        HStack(spacing: 0) {
            if sidebarVisible {
                sidebarRail
                    .frame(width: 268)
                Rectangle()
                    .fill(palette.border)
                    .frame(width: 1)
            }

            mainStage
                .frame(maxWidth: .infinity, maxHeight: .infinity)

            if store.mode == .chat && inspectorVisible {
                Rectangle()
                    .fill(palette.border)
                    .frame(width: 1)
                MastraInspectorPanel(
                    store: store,
                    activeTab: $inspectorTab,
                    palette: palette,
                    onClose: {
                        withAnimation(.easeInOut(duration: 0.16)) { inspectorVisible = false }
                    }
                )
                .frame(width: 390)
            }

            if store.mode == .code && codeInspectorVisible {
                Rectangle()
                    .fill(palette.border)
                    .frame(width: 1)
                CodeInspectorPanel(
                    store: store,
                    activeTab: $codeInspectorTab,
                    palette: palette,
                    onClose: {
                        withAnimation(.easeInOut(duration: 0.16)) { codeInspectorVisible = false }
                    }
                )
                .frame(width: 440)
            }
        }
        .background(palette.canvas)
        // ⌘B / ⌘N must survive sidebar collapse; see `shortcutCarriers`.
        .background(shortcutCarriers)
        .foregroundStyle(palette.ink)
        .preferredColorScheme(activeScheme)
        .frame(minWidth: 940, minHeight: 640)
        .sheet(item: $renamingSession) { session in
            renameDialog(session)
        }
        .alert(
            "删除对话？",
            isPresented: Binding(
                get: { deleteTarget != nil },
                set: { if !$0 { deleteTarget = nil } }
            ),
            presenting: deleteTarget
        ) { target in
            Button("取消", role: .cancel) { deleteTarget = nil }
            Button("删除", role: .destructive) {
                let id = target.id
                deleteTarget = nil
                Task { await store.deleteSession(id) }
            }
        } message: { target in
            Text("确定要删除「\(target.title)」吗？该对话的所有历史消息将被永久移除，无法恢复。")
        }
        .onAppear { inputFocused = true }
        .onChange(of: store.mode) { _, newMode in
            if newMode != .chat, inspectorVisible {
                withAnimation(.easeInOut(duration: 0.16)) { inspectorVisible = false }
            }
            if newMode != .code, codeInspectorVisible {
                withAnimation(.easeInOut(duration: 0.16)) { codeInspectorVisible = false }
            }
        }
    }

    // MARK: - Persistent Keyboard Shortcuts

    /// ⌘B / ⌘N used to be bound to buttons inside the conditionally rendered
    /// `sidebarRail`, so collapsing the sidebar unmounted them and killed
    /// the shortcuts. These zero-size, invisible carriers stay mounted for
    /// the whole window lifetime and own the shortcuts in every sidebar
    /// state.
    private var shortcutCarriers: some View {
        HStack(spacing: 0) {
            Button {
                withAnimation(.easeInOut(duration: 0.16)) { sidebarVisible.toggle() }
            } label: { EmptyView() }
            .keyboardShortcut("b", modifiers: .command)

            Button {
                store.startNewSession()
                inputFocused = true
            } label: { EmptyView() }
            .keyboardShortcut("n", modifiers: .command)
        }
        .opacity(0)
        .frame(width: 0, height: 0)
        .accessibilityHidden(true)
    }
    // MARK: - Main Conversation Stage

    private var mainStage: some View {
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                if !sidebarVisible {
                    Button {
                        withAnimation(.easeInOut(duration: 0.16)) { sidebarVisible = true }
                    } label: {
                        Image(systemName: "sidebar.left")
                            .foregroundStyle(palette.inkDim)
                            .frame(width: 28, height: 28)
                    }
                    .buttonStyle(.wideHitPlain)
                    .help("展开侧边栏 (⌘B)")

                    Button {
                        store.startNewSession()
                    } label: {
                        Image(systemName: "plus")
                            .foregroundStyle(palette.inkDim)
                            .frame(width: 28, height: 28)
                    }
                    .buttonStyle(.wideHitPlain)
                    .help("新建对话 (⌘N)")
                }

                if let active = store.activeSession {
                    Text(active.title)
                        .font(.system(size: 13.5, weight: .medium))
                        .foregroundStyle(palette.ink)
                        .lineLimit(1)
                    Text(store.mode.displayName)
                        .font(.system(size: 10.5, weight: .medium, design: .monospaced))
                        .foregroundStyle(store.mode == .code ? palette.amber : palette.terracotta)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 2)
                        .background(
                            (store.mode == .code ? palette.amber : palette.terracotta).opacity(0.14),
                            in: Capsule()
                        )
                }

                Spacer()

                // Mastra Native Capabilities Quick Access (Chat Mode only)
                if store.mode == .chat {
                    HStack(spacing: 2) {
                        ForEach(MastraInspectorTab.allCases) { tab in
                            let active = inspectorVisible && inspectorTab == tab
                            Button {
                                withAnimation(.easeInOut(duration: 0.16)) {
                                    if inspectorVisible && inspectorTab == tab {
                                        inspectorVisible = false
                                    } else {
                                        inspectorTab = tab
                                        inspectorVisible = true
                                    }
                                }
                            } label: {
                                HStack(spacing: 4) {
                                    Image(systemName: tab.iconName)
                                        .font(.system(size: 10.5))
                                    Text(tab.rawValue)
                                        .font(.system(size: 11.5, weight: active ? .semibold : .medium))
                                }
                                .padding(.horizontal, 8)
                                .padding(.vertical, 4)
                                .foregroundStyle(active ? palette.ink : palette.inkDim)
                                .background(active ? palette.canvas : Color.clear, in: RoundedRectangle(cornerRadius: 6))
                            }
                            .buttonStyle(.wideHitPlain)
                        }
                    }
                    .padding(3)
                    .background(palette.surfaceHover.opacity(0.6), in: RoundedRectangle(cornerRadius: 8))
                    .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(palette.border, lineWidth: 1))
                }

                // Code Diff / MCP Inspector Quick Access (Code Mode only)
                if store.mode == .code {
                    HStack(spacing: 2) {
                        ForEach(CodeInspectorTab.allCases) { tab in
                            let active = codeInspectorVisible && codeInspectorTab == tab
                            Button {
                                withAnimation(.easeInOut(duration: 0.16)) {
                                    if codeInspectorVisible && codeInspectorTab == tab {
                                        codeInspectorVisible = false
                                    } else {
                                        codeInspectorTab = tab
                                        codeInspectorVisible = true
                                    }
                                }
                            } label: {
                                HStack(spacing: 4) {
                                    Image(systemName: tab.iconName)
                                        .font(.system(size: 10.5))
                                    Text(tab.rawValue)
                                        .font(.system(size: 11.5, weight: active ? .semibold : .medium))
                                }
                                .padding(.horizontal, 8)
                                .padding(.vertical, 4)
                                .foregroundStyle(active ? palette.ink : palette.inkDim)
                                .background(active ? palette.canvas : Color.clear, in: RoundedRectangle(cornerRadius: 6))
                            }
                            .buttonStyle(.wideHitPlain)
                        }
                    }
                    .padding(3)
                    .background(palette.surfaceHover.opacity(0.6), in: RoundedRectangle(cornerRadius: 8))
                    .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(palette.border, lineWidth: 1))
                }

                Button {
                    preferredTheme = preferredTheme == "dark" ? "light" : "dark"
                } label: {
                    Image(systemName: activeScheme == .dark ? "sun.max" : "moon")
                        .font(.system(size: 13))
                        .foregroundStyle(palette.inkMuted)
                        .frame(width: 28, height: 28)
                        .background(palette.surfaceHover.opacity(0.6), in: RoundedRectangle(cornerRadius: 8))
                }
                .buttonStyle(.wideHitPlain)
                .help(activeScheme == .dark ? "切换至亮色主题" : "切换至暗色主题")
            }
            .padding(.horizontal, 18)
            .frame(height: 50)

            if store.transcript.isEmpty {
                centeredHeroView
            } else {
                transcriptScrollView
                if let form = store.pendingForms.first {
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
                    .padding(.horizontal, 24)
                    .padding(.bottom, 8)
                }
                if let approval = store.pendingApprovals.first {
                    approvalBanner(approval)
                }
                if let errorText = store.lastError, !errorText.isEmpty {
                    errorBanner(errorText)
                }
                // The web transcript has no native hover actions, so the
                // per-message regenerate affordance lives here instead.
                if !store.isRunning, let last = store.transcript.last, last.role == .assistant {
                    HStack {
                        Spacer()
                        Button {
                            Task { await store.regenerateMessage(at: store.transcript.count - 1) }
                        } label: {
                            Label("重新生成", systemImage: "arrow.counterclockwise")
                                .font(.system(size: 11.5, weight: .medium))
                                .foregroundStyle(palette.inkMuted)
                        }
                        .buttonStyle(.wideHitPlain)
                        .help("重新生成上一条回复")
                    }
                    .frame(maxWidth: 780)
                    .padding(.horizontal, 24)
                }
                composerCard(isHero: false)
                    .frame(maxWidth: 780)
                    .padding(.horizontal, 24)
                    .padding(.bottom, 16)
                    .padding(.top, 6)
            }
        }
    }
    /// Conversation surface rendered by the resident WKWebView (shared
    /// markdown kernel, identical to the Web workbench). Scrolling and
    /// sticky-bottom live inside the web layer (`SmartScroller`); the
    /// native side only feeds transcript snapshots through the bridge and
    /// answers its intent events (open link / reveal file).
    private var transcriptScrollView: some View {
        MarkdownSessionWebView(
            onOpenLink: { url in
                // Only hand web-originated URLs to the system; anything the
                // page produced must stay on http(s) so a crafted href can't
                // invoke file:, applewebdata:, or custom app schemes.
                guard let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https" else {
                    return
                }
                NSWorkspace.shared.open(url)
            },
            onFileAction: { action, filePath, _ in
                guard let url = safeguardedFileURL(filePath, forOpenInEditor: action == "openInEditor") else {
                    return
                }
                if action == "openInEditor" {
                    NSWorkspace.shared.open(url)
                } else {
                    NSWorkspace.shared.activateFileViewerSelecting([url])
                }
            }
        )
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .onAppear {
            // Full snapshot on (re)mount — covers session switches and the
            // hero → transcript transition. The bridge buffers until JS
            // reports `ready`, so a cold start is race-free.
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

    // MARK: - Web bridge intent hardening

    /// Suffixes `NSWorkspace.open` would treat as *launchables* rather than
    /// documents. An injected `openInEditor` must never be able to start
    /// arbitrary apps or shell scripts from inside the WebView.
    private static let blockedFileExtensions: Set<String> = [
        "app", "bundle", "command", "pkg", "dmg", "jar", "exec",
        "sh", "zsh", "bash", "fish", "scpt", "scptd", "osa",
        "workflow", "action", "bat", "cmd", "term", "webloc"
    ]

    /// Validate a WebView-originated path before touching `NSWorkspace`:
    /// - reject empty/traversal paths and known launchable suffixes;
    /// - resolve symlinks so a path can't smuggle outside its root;
    /// - once a workspace is chosen, require the file to live inside it;
    /// - `openInEditor` additionally requires a plain regular file
    ///   (no directories, no app packages).
    private func safeguardedFileURL(_ rawPath: String, forOpenInEditor requiresRegularFile: Bool) -> URL? {
        let trimmed = rawPath.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !trimmed.contains("..") else { return nil }

        let url = URL(fileURLWithPath: trimmed).standardizedFileURL
        guard !Self.blockedFileExtensions.contains(url.pathExtension.lowercased()) else { return nil }

        let resolved = url.resolvingSymlinksInPath()
        let path = resolved.path

        // Confine to the user-selected workspace when one is active.
        let workspace = store.workspacePath.trimmingCharacters(in: .whitespacesAndNewlines)
        if !workspace.isEmpty {
            let root = URL(fileURLWithPath: workspace).standardizedFileURL.resolvingSymlinksInPath().path
            guard path.hasPrefix(root + "/") else { return nil }
        }

        guard FileManager.default.fileExists(atPath: path) else { return nil }
        if requiresRegularFile {
            var isDirectory: ObjCBool = false
            guard FileManager.default.isReadableFile(atPath: path),
                  !FileManager.default.fileExists(atPath: path, isDirectory: &isDirectory) || !isDirectory.boolValue
            else { return nil }
        }
        return resolved
    }

    // MARK: - Differentiated Floating Composer

    func composerCard(isHero: Bool) -> some View {
        ClaudeComposerCard(
            store: store,
            draft: $draft,
            palette: palette,
            isDark: activeScheme == .dark,
            isHero: isHero,
            compact: false,
            onSubmit: submit,
            onPickWorkspace: pickWorkspaceDirectory
        )
    }
    private var workspaceDisplayName: String {
        guard !store.workspacePath.isEmpty else { return "选择项目目录" }
        return URL(fileURLWithPath: store.workspacePath).lastPathComponent
    }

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
    }

    private func submit() {
        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        draft = ""
        Task { await store.sendPrompt(text) }
    }
    private func renameDialog(_ session: OmniSession) -> some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("重命名对话")
                .font(.system(size: 15, weight: .semibold))
                .foregroundStyle(palette.ink)
            TextField("输入新名称", text: $renameText)
                .textFieldStyle(.roundedBorder)
                .onSubmit { commitRename(session) }
            HStack {
                Spacer()
                Button("取消") { renamingSession = nil }
                Button("保存") { commitRename(session) }
                    .buttonStyle(.borderedProminent)
                    .tint(palette.terracotta)
                    .disabled(renameText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
        }
        .padding(20)
        .frame(width: 340)
        .background(palette.surface)
        .preferredColorScheme(activeScheme)
    }

    private func commitRename(_ session: OmniSession) {
        let trimmed = renameText.trimmingCharacters(in: .whitespacesAndNewlines)
        renamingSession = nil
        guard !trimmed.isEmpty, trimmed != session.title else { return }
        Task { await store.renameSession(session.id, title: trimmed) }
    }
}
