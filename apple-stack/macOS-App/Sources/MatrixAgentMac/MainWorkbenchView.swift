import AgentCoreKit
import AppKit
import SwiftUI

/// Full macOS Desktop Workbench Window (Claude / ChatGPT Mac style):
/// - Left sidebar: Chat | Code isolated switcher, search, history with rename & delete, runtime status
/// - Main stage: Centered hero or streaming conversation, collapsible reasoning, tool blocks, approvals
/// - Bottom composer: Chat single-row vs Code multi-line + native NSOpenPanel project directory picker + right-aligned model picker
public struct MainWorkbenchView: View {
    @Bindable var store: OmniSessionStore

    @State private var searchQuery = ""
    @State private var draft = ""
    @State private var renamingSession: OmniSession?
    @State private var renameText = ""
    @State private var deleteTarget: OmniSession?
    @FocusState private var inputFocused: Bool

    private var filteredSessions: [OmniSession] {
        let q = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !q.isEmpty else { return store.modeSessions }
        return store.modeSessions.filter {
            $0.title.lowercased().contains(q) || $0.id.lowercased().contains(q)
        }
    }

    public var body: some View {
        NavigationSplitView {
            sidebarContent
                .navigationSplitViewColumnWidth(min: 230, ideal: 264, max: 320)
        } detail: {
            detailStage
        }
        .frame(minWidth: 920, minHeight: 620)
        .sheet(item: $renamingSession) { session in
            renameSheet(session)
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
    }

    // MARK: - Left Sidebar

    private var sidebarContent: some View {
        VStack(spacing: 0) {
            VStack(spacing: 10) {
                HStack(spacing: 8) {
                    MatrixLogoView(size: 18)
                    Text("MATRIX")
                        .font(.system(size: 12, weight: .semibold, design: .monospaced))
                        .tracking(2.4)
                    Spacer()
                    Circle()
                        .fill(store.connectionState == .connected ? Color.green : Color.orange)
                        .frame(width: 7, height: 7)
                        .help("SSE: \(store.connectionState.rawValue)")
                }

                Picker("Mode", selection: Binding(
                    get: { store.mode },
                    set: { store.switchMode($0) }
                )) {
                    Text("Chat").tag(InteractionMode.chat)
                    Text("Code").tag(InteractionMode.code)
                }
                .pickerStyle(.segmented)

                Button {
                    store.startNewSession()
                    inputFocused = true
                } label: {
                    HStack {
                        Image(systemName: "plus.circle.fill")
                            .foregroundStyle(store.mode == .code ? .orange : .accentColor)
                        Text(store.mode == .code ? "新建 Code 对话" : "新建 Chat 对话")
                            .font(.subheadline.weight(.medium))
                        Spacer()
                        Text("⌘N")
                            .font(.system(size: 10, design: .monospaced))
                            .foregroundStyle(.secondary)
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 7)
                    .background(.quaternary.opacity(0.45), in: RoundedRectangle(cornerRadius: 10))
                }
                .buttonStyle(.plain)
                .keyboardShortcut("n", modifiers: .command)

                HStack(spacing: 6) {
                    Image(systemName: "magnifyingglass")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    TextField(
                        store.mode == .code ? "搜索 Code 历史..." : "搜索 Chat 历史...",
                        text: $searchQuery
                    )
                    .textFieldStyle(.plain)
                    .font(.caption)
                    if !searchQuery.isEmpty {
                        Button {
                            searchQuery = ""
                        } label: {
                            Image(systemName: "xmark.circle.fill")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.horizontal, 9)
                .padding(.vertical, 6)
                .background(.quaternary.opacity(0.35), in: RoundedRectangle(cornerRadius: 9))
            }
            .padding(12)

            Divider().opacity(0.4)

            if filteredSessions.isEmpty {
                VStack(spacing: 6) {
                    Spacer()
                    Text(store.modeSessions.isEmpty ? "暂无 \(store.mode.displayName) 对话记录" : "未找到匹配的对话")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    Spacer()
                }
                .frame(maxWidth: .infinity)
            } else {
                List(selection: Binding<String?>(
                    get: { store.activeSession?.id },
                    set: { newId in
                        guard let newId else { return }
                        Task { await store.selectSession(newId) }
                    }
                )) {
                    ForEach(filteredSessions) { session in
                        HStack(spacing: 8) {
                            Circle()
                                .fill(session.mode == .code ? Color.orange : Color.accentColor)
                                .frame(width: 6, height: 6)
                            Text(session.title.isEmpty ? String(session.id.prefix(8)) : session.title)
                                .lineLimit(1)
                                .font(.system(size: 13))
                            Spacer()
                        }
                        .tag(session.id)
                        .contextMenu {
                            Button {
                                renamingSession = session
                                renameText = session.title
                            } label: {
                                Label("重命名", systemImage: "pencil")
                            }
                            Divider()
                            Button(role: .destructive) {
                                deleteTarget = session
                            } label: {
                                Label("删除", systemImage: "trash")
                            }
                        }
                    }
                }
                .listStyle(.sidebar)
            }

            Divider().opacity(0.4)

            runtimeFooter
        }
    }

    private var runtimeFooter: some View {
        HStack {
            VStack(alignment: .leading, spacing: 2) {
                Text("Runtime")
                    .font(.caption.weight(.semibold))
                if let health = store.health {
                    Text(
                        "MLX: \(health.services.mlxLocal.ok ? "on" : "off") · OC: \(health.services.opencodeV2.version ?? (health.services.opencodeV2.ok ? "on" : "off"))"
                    )
                    .font(.system(size: 10, design: .monospaced))
                    .foregroundStyle(.secondary)
                } else {
                    Text("Connecting...")
                        .font(.system(size: 10, design: .monospaced))
                        .foregroundStyle(.secondary)
                }
            }
            Spacer()
            Button {
                Task { await store.refreshAll() }
            } label: {
                Image(systemName: "arrow.clockwise")
                    .font(.caption)
            }
            .buttonStyle(.plain)
            .help("刷新服务状态")
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
    }

    // MARK: - Detail Stage

    private var detailStage: some View {
        VStack(spacing: 0) {
            transcriptArea
            if let approval = store.pendingApprovals.first {
                approvalBanner(approval)
            }
            if let errorText = store.lastError, !errorText.isEmpty {
                errorBanner(errorText)
            }
            composerArea
        }
        .toolbar {
            ToolbarItem(placement: .navigation) {
                if let active = store.activeSession {
                    Text(active.title)
                        .font(.headline)
                        .lineLimit(1)
                }
            }
        }
    }

    private var transcriptArea: some View {
        ScrollViewReader { proxy in
            ScrollView {
                if store.transcript.isEmpty {
                    VStack(spacing: 14) {
                        Spacer(minLength: 140)
                        HStack(spacing: 12) {
                            MatrixLogoView(size: 32)
                            Text(store.mode == .code ? "准备好开始编码了吗？" : "今天想聊点什么？")
                                .font(.system(size: 28, weight: .regular, design: .serif))
                        }
                        Text(
                            store.mode == .code
                                ? "Code 模式 · OpenCode 2.x 与本地工作区工具链"
                                : "Chat 模式 · Apple Silicon MLX 与 Vercel AI Gateway 统一路由"
                        )
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.horizontal, 24)
                } else {
                    LazyVStack(alignment: .leading, spacing: 18) {
                        ForEach(store.transcript) { entry in
                            transcriptRow(entry)
                        }
                        Color.clear.frame(height: 1).id("main-bottom")
                    }
                    .frame(maxWidth: 780)
                    .padding(.horizontal, 28)
                    .padding(.vertical, 22)
                    .frame(maxWidth: .infinity)
                }
            }
            .onChange(of: store.transcript.last?.content) { _, _ in
                proxy.scrollTo("main-bottom", anchor: .bottom)
            }
            .onChange(of: store.transcript.count) { _, _ in
                withAnimation(.easeOut(duration: 0.15)) {
                    proxy.scrollTo("main-bottom", anchor: .bottom)
                }
            }
        }
    }

    @ViewBuilder
    private func transcriptRow(_ entry: TranscriptEntry) -> some View {
        if entry.role == .user {
            HStack {
                Spacer(minLength: 80)
                VStack(alignment: .trailing, spacing: 4) {
                    Text(entry.content)
                        .textSelection(.enabled)
                        .font(.system(size: 14.5))
                        .lineSpacing(3)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 10)
                        .background(.quaternary.opacity(0.6), in: RoundedRectangle(cornerRadius: 16))

                    Button {
                        NSPasteboard.general.clearContents()
                        NSPasteboard.general.setString(entry.content, forType: .string)
                    } label: {
                        Image(systemName: "doc.on.doc")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                    }
                    .buttonStyle(.plain)
                    .help("复制提示词")
                }
            }
        } else {
            HStack(alignment: .top, spacing: 12) {
                MatrixLogoView(size: 20)
                    .padding(.top, 2)

                VStack(alignment: .leading, spacing: 8) {
                    if !entry.reasoning.isEmpty {
                        DisclosureGroup("思考过程") {
                            Text(entry.reasoning)
                                .font(.caption)
                                .foregroundStyle(.secondary)
                                .textSelection(.enabled)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .padding(.top, 4)
                        }
                        .font(.caption.weight(.medium))
                        .foregroundStyle(.secondary)
                    }

                    if !entry.tools.isEmpty {
                        VStack(alignment: .leading, spacing: 4) {
                            ForEach(entry.tools) { tool in
                                HStack(spacing: 6) {
                                    Image(
                                        systemName: tool.status == .running
                                            ? "gearshape.2"
                                            : (tool.status == .success ? "checkmark.circle.fill" : "xmark.circle.fill")
                                    )
                                    .foregroundStyle(tool.status == .error ? .red : (tool.status == .success ? .green : .secondary))
                                    Text(tool.toolName)
                                        .font(.system(size: 11.5, design: .monospaced))
                                        .foregroundStyle(.secondary)
                                }
                            }
                        }
                        .padding(.vertical, 2)
                    }

                    if !entry.content.isEmpty {
                        if let attributed = try? AttributedString(
                            markdown: entry.content,
                            options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)
                        ) {
                            Text(attributed)
                                .textSelection(.enabled)
                                .font(.system(size: 14.5))
                                .lineSpacing(4)
                        } else {
                            Text(entry.content)
                                .textSelection(.enabled)
                                .font(.system(size: 14.5))
                                .lineSpacing(4)
                        }
                    }

                    if let error = entry.error {
                        Text("✗ \(error)")
                            .font(.system(size: 12, design: .monospaced))
                            .foregroundStyle(.red)
                    }

                    if !entry.streaming {
                        VStack(alignment: .leading, spacing: 4) {
                            HStack(spacing: 6) {
                                Text(entry.mode.displayName)
                                if let modelId = entry.modelId {
                                    Text("· \(modelId)")
                                }
                            }
                            .font(.system(size: 10.5, design: .monospaced))
                            .foregroundStyle(.secondary)

                            if !entry.content.isEmpty {
                                Button {
                                    NSPasteboard.general.clearContents()
                                    NSPasteboard.general.setString(entry.content, forType: .string)
                                } label: {
                                    Image(systemName: "doc.on.doc")
                                        .font(.caption)
                                        .foregroundStyle(.secondary)
                                }
                                .buttonStyle(.plain)
                                .help("复制回复")
                            }
                        }
                        .padding(.top, 2)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
    }

    // MARK: - Composer (Chat single-row vs Code multi-line + workspace picker)

    private var composerArea: some View {
        VStack(spacing: 0) {
            if store.mode == .chat {
                HStack(alignment: .bottom, spacing: 10) {
                    TextField("有什么可以帮你的？", text: $draft, axis: .vertical)
                        .textFieldStyle(.plain)
                        .font(.system(size: 14.5))
                        .lineLimit(1...6)
                        .focused($inputFocused)
                        .onSubmit { submit() }
                        .padding(.vertical, 6)
                        .padding(.leading, 6)

                    rightControls
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .background(.background.secondary, in: RoundedRectangle(cornerRadius: 16))
                .overlay(
                    RoundedRectangle(cornerRadius: 16)
                        .strokeBorder(.separator.opacity(0.6), lineWidth: 1)
                )
            } else {
                VStack(spacing: 0) {
                    TextField("描述编码任务、审查工作区代码或执行终端命令...", text: $draft, axis: .vertical)
                        .textFieldStyle(.plain)
                        .font(.system(size: 13.5, design: .monospaced))
                        .lineLimit(2...8)
                        .focused($inputFocused)
                        .onSubmit { submit() }
                        .padding(.horizontal, 14)
                        .padding(.top, 12)
                        .padding(.bottom, 10)

                    Divider().opacity(0.4)

                    HStack {
                        Button(action: pickWorkspaceDirectory) {
                            HStack(spacing: 5) {
                                Image(systemName: "folder.fill")
                                    .foregroundStyle(.orange)
                                Text(workspaceDisplayName)
                                    .font(.system(size: 11.5, design: .monospaced))
                                    .lineLimit(1)
                            }
                            .padding(.horizontal, 8)
                            .padding(.vertical, 4)
                            .background(.quaternary.opacity(0.4), in: RoundedRectangle(cornerRadius: 8))
                        }
                        .buttonStyle(.plain)
                        .help(store.workspacePath.isEmpty ? "选择项目目录" : store.workspacePath)

                        Spacer()

                        rightControls
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 7)
                }
                .background(.background.secondary, in: RoundedRectangle(cornerRadius: 16))
                .overlay(
                    RoundedRectangle(cornerRadius: 16)
                        .strokeBorder(Color.orange.opacity(0.45), lineWidth: 1)
                )
            }
        }
        .frame(maxWidth: 780)
        .padding(.horizontal, 24)
        .padding(.bottom, 18)
        .padding(.top, 8)
    }

    private var rightControls: some View {
        HStack(spacing: 8) {
            Menu {
                ForEach([ModelTier.auto, .local, .cloudFast], id: \.self) { tier in
                    Button {
                        store.currentModelTier = tier
                    } label: {
                        HStack {
                            Text("\(tier.displayTitle(for: store.mode)) (\(tier.sourceBadge))")
                            if store.currentModelTier == tier {
                                Image(systemName: "checkmark")
                            }
                        }
                    }
                }
            } label: {
                HStack(spacing: 4) {
                    Text(store.currentModelTier.displayTitle(for: store.mode))
                        .font(.caption.weight(.medium))
                    Text(store.currentModelTier.sourceBadge)
                        .font(.system(size: 10, design: .monospaced))
                        .foregroundStyle(.secondary)
                }
                .padding(.horizontal, 8)
                .padding(.vertical, 5)
                .background(.quaternary.opacity(0.5), in: RoundedRectangle(cornerRadius: 9))
            }
            .menuStyle(.borderlessButton)

            if store.isRunning {
                Button {
                    Task { await store.abortGeneration() }
                } label: {
                    Image(systemName: "stop.circle.fill")
                        .font(.title2)
                        .foregroundStyle(.red)
                }
                .buttonStyle(.plain)
            } else {
                Button(action: submit) {
                    Image(systemName: "arrow.up.circle.fill")
                        .font(.title2)
                        .foregroundStyle(store.mode == .code ? Color.orange : Color.accentColor)
                }
                .buttonStyle(.plain)
                .disabled(draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
        }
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

    private func approvalBanner(_ request: ApprovalRequest) -> some View {
        HStack(spacing: 10) {
            Image(systemName: "exclamationmark.shield.fill")
                .foregroundStyle(.orange)
            VStack(alignment: .leading, spacing: 2) {
                Text("需要审批 · \(request.toolName)")
                    .font(.caption.weight(.semibold))
                Text(request.summary)
                    .font(.caption2)
                    .foregroundStyle(.secondary)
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
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
        .background(.orange.opacity(0.12))
    }

    private func errorBanner(_ errorText: String) -> some View {
        HStack(spacing: 8) {
            Image(systemName: "exclamationmark.triangle.fill")
                .foregroundStyle(.red)
            Text(errorText)
                .font(.caption)
                .foregroundStyle(.red)
                .lineLimit(2)
            Spacer()
            Button {
                store.lastError = nil
            } label: {
                Image(systemName: "xmark")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
            }
            .buttonStyle(.plain)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 8)
        .background(.red.opacity(0.1))
    }

    private func renameSheet(_ session: OmniSession) -> some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("重命名对话")
                .font(.headline)
            TextField("输入新名称", text: $renameText)
                .textFieldStyle(.roundedBorder)
                .onSubmit { commitRename(session) }
            HStack {
                Spacer()
                Button("取消") { renamingSession = nil }
                Button("保存") { commitRename(session) }
                    .buttonStyle(.borderedProminent)
                    .disabled(renameText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
        }
        .padding(20)
        .frame(width: 340)
    }

    private func commitRename(_ session: OmniSession) {
        let trimmed = renameText.trimmingCharacters(in: .whitespacesAndNewlines)
        renamingSession = nil
        guard !trimmed.isEmpty, trimmed != session.title else { return }
        Task {
            _ = try? await store.client.renameSession(sessionId: session.id, title: trimmed)
            await store.refreshAll()
        }
    }
}

/// Theme-adaptive Matrix bracket-grid vector mark rendered natively in SwiftUI.
public struct MatrixLogoView: View {
    public let size: CGFloat

    public init(size: CGFloat = 20) {
        self.size = size
    }

    public var body: some View {
        Canvas { ctx, canvasSize in
            let scale = min(canvasSize.width, canvasSize.height) / 120.0
            let ink = GraphicsContext.Shading.color(.primary)
            let accent = GraphicsContext.Shading.color(Color(red: 0.85, green: 0.46, blue: 0.34))

            var leftBracket = Path()
            leftBracket.addRoundedRect(in: CGRect(x: 18 * scale, y: 20 * scale, width: 12 * scale, height: 80 * scale), cornerSize: CGSize(width: 4 * scale, height: 4 * scale))
            leftBracket.addRect(CGRect(x: 24 * scale, y: 20 * scale, width: 18 * scale, height: 12 * scale))
            leftBracket.addRect(CGRect(x: 24 * scale, y: 88 * scale, width: 18 * scale, height: 12 * scale))
            ctx.fill(leftBracket, with: ink)

            var rightBracket = Path()
            rightBracket.addRoundedRect(in: CGRect(x: 90 * scale, y: 20 * scale, width: 12 * scale, height: 80 * scale), cornerSize: CGSize(width: 4 * scale, height: 4 * scale))
            rightBracket.addRect(CGRect(x: 78 * scale, y: 20 * scale, width: 18 * scale, height: 12 * scale))
            rightBracket.addRect(CGRect(x: 78 * scale, y: 88 * scale, width: 18 * scale, height: 12 * scale))
            ctx.fill(rightBracket, with: ink)

            let r = CGSize(width: 3 * scale, height: 3 * scale)
            ctx.fill(Path(roundedRect: CGRect(x: 42 * scale, y: 42 * scale, width: 15 * scale, height: 15 * scale), cornerSize: r), with: ink)
            ctx.fill(Path(roundedRect: CGRect(x: 63 * scale, y: 42 * scale, width: 15 * scale, height: 15 * scale), cornerSize: r), with: accent)
            ctx.fill(Path(roundedRect: CGRect(x: 42 * scale, y: 63 * scale, width: 15 * scale, height: 15 * scale), cornerSize: r), with: ink)
            ctx.fill(Path(roundedRect: CGRect(x: 63 * scale, y: 63 * scale, width: 15 * scale, height: 15 * scale), cornerSize: r), with: ink)
        }
        .frame(width: size, height: size)
    }
}
