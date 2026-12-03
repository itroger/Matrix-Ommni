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
    @State private var sidebarVisible = true
    @State private var searchQuery = ""
    @State private var draft = ""
    @State private var hoveredSessionId: String?
    @State private var hoveredEntryId: String?
    @State private var editingUserIndex: Int?
    @State private var editingUserText = ""
    @State private var copiedEntryId: String?

    @State private var renamingSession: OmniSession?
    @State private var renameText = ""
    @State private var deleteTarget: OmniSession?
    @FocusState private var inputFocused: Bool

    private var activeScheme: ColorScheme {
        preferredTheme == "light" ? .light : .dark
    }

    private var palette: ClaudePalette {
        ClaudePalette.forScheme(activeScheme)
    }

    private var groupedSessions: [(bucket: HistoryBucket, items: [OmniSession])] {
        let q = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let filtered = store.modeSessions.filter {
            q.isEmpty || $0.title.lowercased().contains(q) || $0.id.lowercased().contains(q)
        }
        var map: [HistoryBucket: [OmniSession]] = [:]
        for s in filtered {
            let b = HistoryBucket.bucket(for: s.updatedAt.isEmpty ? s.createdAt : s.updatedAt)
            map[b, default: []].append(s)
        }
        return HistoryBucket.allCases.compactMap { bucket in
            guard let items = map[bucket], !items.isEmpty else { return nil }
            return (bucket, items)
        }
    }

    private let quickPrompts: [(label: String, prompt: String, mode: InteractionMode)] = [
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
        }
        .background(palette.canvas)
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
    }

    // MARK: - Left Claude-Style Sidebar

    private var sidebarRail: some View {
        VStack(spacing: 0) {
            // Top Brand Bar
            HStack(spacing: 8) {
                MatrixLogoView(size: 20, ink: palette.ink, accent: palette.terracotta)
                Text("MATRIX")
                    .font(.system(size: 12, weight: .semibold, design: .monospaced))
                    .tracking(2.4)
                    .foregroundStyle(palette.ink)
                Spacer()
                Button {
                    withAnimation(.easeInOut(duration: 0.16)) { sidebarVisible = false }
                } label: {
                    Image(systemName: "sidebar.left")
                        .font(.system(size: 13))
                        .foregroundStyle(palette.inkDim)
                        .frame(width: 26, height: 26)
                }
                .buttonStyle(.plain)
                .help("收起侧边栏 (⌘B)")
                .keyboardShortcut("b", modifiers: .command)
            }
            .padding(.horizontal, 14)
            .frame(height: 50)

            // Mode Switcher, New Chat & Search
            VStack(spacing: 8) {
                HStack(spacing: 3) {
                    modeTab(.chat, title: "Chat", icon: "bubble.left")
                    modeTab(.code, title: "Code", icon: "terminal")
                }
                .padding(3)
                .background(palette.canvas.opacity(0.75), in: RoundedRectangle(cornerRadius: 11))
                .overlay(
                    RoundedRectangle(cornerRadius: 11)
                        .strokeBorder(palette.border.opacity(0.85), lineWidth: 1)
                )

                Button {
                    store.startNewSession()
                    inputFocused = true
                } label: {
                    HStack(spacing: 8) {
                        ZStack {
                            Circle()
                                .fill(store.mode == .code ? palette.amber : palette.terracotta)
                                .frame(width: 19, height: 19)
                            Image(systemName: "plus")
                                .font(.system(size: 10, weight: .bold))
                                .foregroundStyle(.white)
                        }
                        Text(store.mode == .code ? "新建 Code 对话" : "新建 Chat 对话")
                            .font(.system(size: 12.5, weight: .medium))
                            .foregroundStyle(palette.ink)
                        Spacer()
                        Text("⌘N")
                            .font(.system(size: 10, design: .monospaced))
                            .foregroundStyle(palette.inkDim)
                    }
                    .padding(.horizontal, 11)
                    .padding(.vertical, 8)
                    .background(palette.surface, in: RoundedRectangle(cornerRadius: 11))
                    .overlay(
                        RoundedRectangle(cornerRadius: 11)
                            .strokeBorder(palette.border, lineWidth: 1)
                    )
                }
                .buttonStyle(.plain)
                .keyboardShortcut("n", modifiers: .command)

                HStack(spacing: 6) {
                    Image(systemName: "magnifyingglass")
                        .font(.system(size: 11))
                        .foregroundStyle(palette.inkDim)
                    TextField(
                        store.mode == .code ? "搜索 Code 历史..." : "搜索 Chat 历史...",
                        text: $searchQuery
                    )
                    .textFieldStyle(.plain)
                    .font(.system(size: 12))
                    .foregroundStyle(palette.ink)
                    if !searchQuery.isEmpty {
                        Button { searchQuery = "" } label: {
                            Image(systemName: "xmark")
                                .font(.system(size: 9, weight: .semibold))
                                .foregroundStyle(palette.inkDim)
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.horizontal, 10)
                .frame(height: 30)
                .background(palette.canvas.opacity(0.6), in: RoundedRectangle(cornerRadius: 10))
                .overlay(
                    RoundedRectangle(cornerRadius: 10)
                        .strokeBorder(palette.border.opacity(0.8), lineWidth: 1)
                )
            }
            .padding(.horizontal, 12)
            .padding(.bottom, 10)

            // Time-Grouped History Rail
            ScrollView {
                if groupedSessions.isEmpty {
                    Text(store.modeSessions.isEmpty ? "暂无 \(store.mode.displayName) 对话记录" : "未找到匹配的对话")
                        .font(.system(size: 12))
                        .foregroundStyle(palette.inkDim)
                        .frame(maxWidth: .infinity)
                        .padding(.top, 36)
                } else {
                    LazyVStack(alignment: .leading, spacing: 14) {
                        ForEach(groupedSessions, id: \.bucket) { group in
                            VStack(alignment: .leading, spacing: 3) {
                                Text(group.bucket.rawValue)
                                    .font(.system(size: 11, weight: .medium))
                                    .foregroundStyle(palette.inkDim)
                                    .padding(.horizontal, 10)
                                    .padding(.bottom, 2)

                                ForEach(group.items) { session in
                                    sessionRow(session)
                                }
                            }
                        }
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                }
            }

            Rectangle()
                .fill(palette.border.opacity(0.8))
                .frame(height: 1)

            // Compact Runtime Telemetry Footer
            Button {
                Task { await store.refreshAll() }
            } label: {
                VStack(alignment: .leading, spacing: 4) {
                    HStack {
                        HStack(spacing: 6) {
                            Circle()
                                .fill(store.connectionState == .connected ? palette.sage : palette.amber)
                                .frame(width: 7, height: 7)
                            Text("Runtime")
                                .font(.system(size: 11.5, weight: .medium))
                                .foregroundStyle(palette.ink)
                        }
                        Spacer()
                        Text("\(store.health?.services.mcpToolsCount ?? 0) MCP")
                            .font(.system(size: 10, design: .monospaced))
                            .foregroundStyle(palette.inkDim)
                    }
                    HStack {
                        Text("MLX: \(store.health?.services.mlxLocal.ok == true ? "online" : "standby")")
                        Spacer()
                        Text("OC: \(store.health?.services.opencodeV2.version ?? (store.health?.services.opencodeV2.ok == true ? "on" : "off"))")
                    }
                    .font(.system(size: 10, design: .monospaced))
                    .foregroundStyle(palette.inkDim)
                }
                .padding(.horizontal, 11)
                .padding(.vertical, 8)
                .background(palette.surface.opacity(0.65), in: RoundedRectangle(cornerRadius: 11))
                .overlay(
                    RoundedRectangle(cornerRadius: 11)
                        .strokeBorder(palette.border.opacity(0.85), lineWidth: 1)
                )
            }
            .buttonStyle(.plain)
            .padding(10)
            .help("点击刷新后端运行状态")
        }
        .background(palette.sidebar)
    }

    private func modeTab(_ target: InteractionMode, title: String, icon: String) -> some View {
        let active = store.mode == target
        return Button {
            store.switchMode(target)
        } label: {
            HStack(spacing: 5) {
                Image(systemName: icon)
                    .font(.system(size: 11))
                Text(title)
                    .font(.system(size: 12, weight: .medium))
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 6)
            .foregroundStyle(active ? (target == .code ? palette.amber : palette.terracotta) : palette.inkDim)
            .background(active ? palette.surface : Color.clear, in: RoundedRectangle(cornerRadius: 8))
            .overlay(
                RoundedRectangle(cornerRadius: 8)
                    .strokeBorder(active ? palette.border.opacity(0.8) : Color.clear, lineWidth: 1)
            )
        }
        .buttonStyle(.plain)
    }

    private func sessionRow(_ session: OmniSession) -> some View {
        let active = store.activeSession?.id == session.id
        let hovered = hoveredSessionId == session.id
        let isCode = session.mode == .code

        return HStack(spacing: 7) {
            Button {
                Task { await store.selectSession(session.id) }
            } label: {
                HStack(spacing: 8) {
                    Circle()
                        .fill(isCode ? palette.amber : palette.terracotta)
                        .frame(width: 6, height: 6)
                    Text(session.title.isEmpty ? String(session.id.prefix(8)) : session.title)
                        .font(.system(size: 13, weight: active ? .medium : .regular))
                        .foregroundStyle(active ? palette.ink : palette.inkMuted)
                        .lineLimit(1)
                    Spacer(minLength: 4)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if hovered {
                Menu {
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
                } label: {
                    Image(systemName: "ellipsis")
                        .font(.system(size: 12))
                        .foregroundStyle(palette.inkMuted)
                        .frame(width: 22, height: 22)
                        .background(palette.surface, in: RoundedRectangle(cornerRadius: 6))
                }
                .menuStyle(.borderlessButton)
                .menuIndicator(.hidden)
                .frame(width: 22)
            } else if active {
                Text(HistoryBucket.relativeTime(for: session.updatedAt.isEmpty ? session.createdAt : session.updatedAt))
                    .font(.system(size: 10, design: .monospaced))
                    .foregroundStyle(palette.inkDim)
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 7)
        .background(
            active ? palette.surfaceActive : (hovered ? palette.surfaceHover : Color.clear),
            in: RoundedRectangle(cornerRadius: 10)
        )
        .onHover { isOver in
            hoveredSessionId = isOver ? session.id : (hoveredSessionId == session.id ? nil : hoveredSessionId)
        }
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
                    .buttonStyle(.plain)
                    .help("展开侧边栏 (⌘B)")

                    Button {
                        store.startNewSession()
                    } label: {
                        Image(systemName: "plus")
                            .foregroundStyle(palette.inkDim)
                            .frame(width: 28, height: 28)
                    }
                    .buttonStyle(.plain)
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

                Button {
                    preferredTheme = preferredTheme == "dark" ? "light" : "dark"
                } label: {
                    Image(systemName: activeScheme == .dark ? "sun.max" : "moon")
                        .font(.system(size: 13))
                        .foregroundStyle(palette.inkMuted)
                        .frame(width: 28, height: 28)
                        .background(palette.surfaceHover.opacity(0.6), in: RoundedRectangle(cornerRadius: 8))
                }
                .buttonStyle(.plain)
                .help(activeScheme == .dark ? "切换至亮色主题" : "切换至暗色主题")
            }
            .padding(.horizontal, 18)
            .frame(height: 50)

            if store.transcript.isEmpty {
                centeredHeroView
            } else {
                transcriptScrollView
                if let approval = store.pendingApprovals.first {
                    approvalBanner(approval)
                }
                if let errorText = store.lastError, !errorText.isEmpty {
                    errorBanner(errorText)
                }
                composerCard(isHero: false)
                    .frame(maxWidth: 780)
                    .padding(.horizontal, 24)
                    .padding(.bottom, 16)
                    .padding(.top, 6)
            }
        }
    }

    private var centeredHeroView: some View {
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
                        : "Chat 模式 · Apple Silicon MLX 与 Vercel AI Gateway 统一路由"
                )
                .font(.system(size: 13))
                .foregroundStyle(palette.inkDim)
            }

            composerCard(isHero: true)
                .frame(maxWidth: 680)
                .padding(.horizontal, 24)

            HStack(spacing: 8) {
                ForEach(quickPrompts.filter { $0.mode == store.mode }, id: \.label) { item in
                    Button {
                        Task { await store.sendPrompt(item.prompt) }
                    } label: {
                        Text(item.label)
                            .font(.system(size: 12))
                            .foregroundStyle(palette.inkMuted)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 6)
                            .background(palette.surface, in: Capsule())
                            .overlay(Capsule().strokeBorder(palette.border, lineWidth: 1))
                    }
                    .buttonStyle(.plain)
                }
            }

            if let errorText = store.lastError, !errorText.isEmpty {
                errorBanner(errorText)
                    .frame(maxWidth: 680)
            }

            Spacer()
            Spacer()
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private var transcriptScrollView: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 22) {
                    ForEach(Array(store.transcript.enumerated()), id: \.element.id) { idx, entry in
                        messageTurnView(entry, index: idx)
                    }
                    Color.clear.frame(height: 1).id("main-bottom")
                }
                .frame(maxWidth: 780)
                .padding(.horizontal, 28)
                .padding(.vertical, 20)
                .frame(maxWidth: .infinity)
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
    private func messageTurnView(_ entry: TranscriptEntry, index: Int) -> some View {
        let isHovered = hoveredEntryId == entry.id

        if entry.role == .user {
            if editingUserIndex == index {
                HStack {
                    Spacer(minLength: 60)
                    VStack(alignment: .leading, spacing: 8) {
                        TextField("", text: $editingUserText, axis: .vertical)
                            .textFieldStyle(.plain)
                            .font(.system(size: 14.5))
                            .lineLimit(2...8)
                        HStack {
                            Text("修改后将重新生成此条及之后的回复")
                                .font(.system(size: 11))
                                .foregroundStyle(palette.inkDim)
                            Spacer()
                            Button("取消") { editingUserIndex = nil }
                                .buttonStyle(.plain)
                                .font(.system(size: 12))
                                .foregroundStyle(palette.inkMuted)
                                .padding(.horizontal, 10)
                                .padding(.vertical, 4)
                                .background(palette.surfaceHover, in: RoundedRectangle(cornerRadius: 7))
                            Button("保存并发送") {
                                let text = editingUserText
                                editingUserIndex = nil
                                Task { await store.editAndResendMessage(at: index, newContent: text) }
                            }
                            .buttonStyle(.plain)
                            .font(.system(size: 12, weight: .medium))
                            .foregroundStyle(.white)
                            .padding(.horizontal, 11)
                            .padding(.vertical, 4)
                            .background(palette.terracotta, in: RoundedRectangle(cornerRadius: 7))
                        }
                    }
                    .padding(12)
                    .background(palette.surface, in: RoundedRectangle(cornerRadius: 16))
                    .overlay(
                        RoundedRectangle(cornerRadius: 16)
                            .strokeBorder(palette.terracotta.opacity(0.6), lineWidth: 1.5)
                    )
                    .frame(maxWidth: 580)
                }
            } else {
                HStack {
                    Spacer(minLength: 80)
                    VStack(alignment: .trailing, spacing: 4) {
                        Text(entry.content)
                            .textSelection(.enabled)
                            .font(.system(size: 14.5))
                            .lineSpacing(4)
                            .foregroundStyle(palette.ink)
                            .padding(.horizontal, 15)
                            .padding(.vertical, 10)
                            .background(palette.surfaceHover, in: RoundedRectangle(cornerRadius: 16))
                            .overlay(
                                RoundedRectangle(cornerRadius: 16)
                                    .strokeBorder(palette.border.opacity(0.85), lineWidth: 1)
                            )

                        HStack(spacing: 4) {
                            iconAction("pencil", help: "编辑", disabled: store.isRunning) {
                                editingUserIndex = index
                                editingUserText = entry.content
                            }
                            iconAction(copiedEntryId == entry.id ? "checkmark" : "doc.on.doc", help: "复制") {
                                copyToClipboard(entry.content, id: entry.id)
                            }
                            iconAction("arrow.uturn.backward", help: "撤回") {
                                Task {
                                    if let recalled = await store.recallMessage(at: index) {
                                        draft = recalled
                                        inputFocused = true
                                    }
                                }
                            }
                        }
                        .opacity(isHovered ? 1 : 0)
                        .animation(.easeInOut(duration: 0.12), value: isHovered)
                    }
                }
                .onHover { hoveredEntryId = $0 ? entry.id : (hoveredEntryId == entry.id ? nil : hoveredEntryId) }
            }
        } else {
            HStack(alignment: .top, spacing: 12) {
                MatrixLogoView(size: 20, ink: palette.ink, accent: palette.terracotta)
                    .padding(.top, 3)

                VStack(alignment: .leading, spacing: 8) {
                    if !entry.reasoning.isEmpty {
                        DisclosureGroup {
                            Text(entry.reasoning)
                                .font(.system(size: 12))
                                .foregroundStyle(palette.inkMuted)
                                .textSelection(.enabled)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .padding(.top, 4)
                        } label: {
                            Text(entry.streaming ? "正在思考..." : "思考过程")
                                .font(.system(size: 12, weight: .medium))
                                .foregroundStyle(palette.inkDim)
                        }
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(palette.sidebar.opacity(0.65), in: RoundedRectangle(cornerRadius: 10))
                        .overlay(
                            RoundedRectangle(cornerRadius: 10)
                                .strokeBorder(palette.border.opacity(0.7), lineWidth: 1)
                        )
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
                                    .font(.system(size: 11))
                                    .foregroundStyle(
                                        tool.status == .error
                                            ? palette.crimson
                                            : (tool.status == .success ? palette.sage : palette.amber)
                                    )
                                    Text(tool.toolName)
                                        .font(.system(size: 11.5, design: .monospaced))
                                        .foregroundStyle(palette.inkMuted)
                                }
                                .padding(.horizontal, 9)
                                .padding(.vertical, 4)
                                .background(palette.surface, in: RoundedRectangle(cornerRadius: 8))
                                .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(palette.border, lineWidth: 1))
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
                                .font(.system(size: 14.5))
                                .lineSpacing(5)
                                .foregroundStyle(palette.ink)
                        } else {
                            Text(entry.content)
                                .textSelection(.enabled)
                                .font(.system(size: 14.5))
                                .lineSpacing(5)
                                .foregroundStyle(palette.ink)
                        }
                    }

                    if let error = entry.error {
                        Text("✗ \(error)")
                            .font(.system(size: 12, design: .monospaced))
                            .foregroundStyle(palette.crimson)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 8)
                            .background(palette.crimson.opacity(0.1), in: RoundedRectangle(cornerRadius: 10))
                    }

                    if !entry.streaming {
                        VStack(alignment: .leading, spacing: 6) {
                            HStack(spacing: 5) {
                                Text("▣")
                                    .foregroundStyle(entry.mode == .code ? palette.amber : palette.terracotta)
                                Text(entry.mode.displayName)
                                    .foregroundStyle(palette.inkMuted)
                                if let modelId = entry.modelId {
                                    Text("· \(modelId.split(separator: "/").last.map(String.init) ?? modelId)")
                                }
                            }
                            .font(.system(size: 10.5, design: .monospaced))
                            .foregroundStyle(palette.inkDim)

                            HStack(spacing: 4) {
                                if !entry.content.isEmpty {
                                    iconAction(
                                        copiedEntryId == entry.id ? "checkmark" : "doc.on.doc",
                                        help: "复制"
                                    ) {
                                        copyToClipboard(entry.content, id: entry.id)
                                    }
                                }
                                iconAction(
                                    "arrow.counterclockwise",
                                    help: "重做",
                                    disabled: store.isRunning
                                ) {
                                    Task { await store.regenerateMessage(at: index) }
                                }
                            }
                            .opacity(isHovered ? 1 : 0.7)
                        }
                        .padding(.top, 2)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .onHover { hoveredEntryId = $0 ? entry.id : (hoveredEntryId == entry.id ? nil : hoveredEntryId) }
        }
    }

    // MARK: - Differentiated Floating Composer

    private func composerCard(isHero: Bool) -> some View {
        Group {
            if store.mode == .chat {
                HStack(alignment: .bottom, spacing: 10) {
                    TextField("有什么可以帮你的？", text: $draft, axis: .vertical)
                        .textFieldStyle(.plain)
                        .font(.system(size: 14.5))
                        .foregroundStyle(palette.ink)
                        .lineLimit(1...6)
                        .focused($inputFocused)
                        .onSubmit { submit() }
                        .padding(.vertical, 6)
                        .padding(.leading, 6)

                    rightControls
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .background(palette.surface, in: RoundedRectangle(cornerRadius: 18))
                .overlay(RoundedRectangle(cornerRadius: 18).strokeBorder(palette.border, lineWidth: 1))
                .shadow(color: .black.opacity(activeScheme == .dark ? 0.35 : 0.08), radius: 18, y: 6)
            } else {
                VStack(spacing: 0) {
                    TextField("描述编码任务、审查工作区代码或执行终端命令...", text: $draft, axis: .vertical)
                        .textFieldStyle(.plain)
                        .font(.system(size: 13.5, design: .monospaced))
                        .foregroundStyle(palette.ink)
                        .lineLimit(isHero ? 3...8 : 2...8)
                        .focused($inputFocused)
                        .onSubmit { submit() }
                        .padding(.horizontal, 16)
                        .padding(.top, 14)
                        .padding(.bottom, 10)

                    Rectangle()
                        .fill(palette.border.opacity(0.75))
                        .frame(height: 1)

                    HStack {
                        Button(action: pickWorkspaceDirectory) {
                            HStack(spacing: 6) {
                                Image(systemName: "folder.fill")
                                    .font(.system(size: 12))
                                    .foregroundStyle(palette.amber)
                                Text(workspaceDisplayName)
                                    .font(.system(size: 11.5, weight: .medium, design: .monospaced))
                                    .foregroundStyle(palette.amber)
                                    .lineLimit(1)
                                Image(systemName: "chevron.down")
                                    .font(.system(size: 9))
                                    .foregroundStyle(palette.amber.opacity(0.7))
                            }
                            .padding(.horizontal, 9)
                            .padding(.vertical, 5)
                            .background(palette.surfaceHover.opacity(0.7), in: RoundedRectangle(cornerRadius: 9))
                        }
                        .buttonStyle(.plain)
                        .help(store.workspacePath.isEmpty ? "选择项目目录" : store.workspacePath)

                        Spacer()

                        rightControls
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                    .background(palette.sidebar.opacity(0.45))
                }
                .clipShape(RoundedRectangle(cornerRadius: 18))
                .background(palette.surface, in: RoundedRectangle(cornerRadius: 18))
                .overlay(RoundedRectangle(cornerRadius: 18).strokeBorder(palette.amber.opacity(0.42), lineWidth: 1))
                .shadow(color: .black.opacity(activeScheme == .dark ? 0.38 : 0.1), radius: 20, y: 8)
            }
        }
    }

    private var rightControls: some View {
        HStack(spacing: 8) {
            Menu {
                ForEach([ModelTier.auto, .local, .cloudFast], id: \.self) { tier in
                    Button {
                        store.currentModelTier = tier
                    } label: {
                        HStack {
                            Text("\(tier.displayTitle(for: store.mode))  ·  \(tier.sourceBadge)")
                            if store.currentModelTier == tier {
                                Image(systemName: "checkmark")
                            }
                        }
                    }
                }
            } label: {
                HStack(spacing: 5) {
                    Text(store.currentModelTier.displayTitle(for: store.mode))
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(palette.ink)
                    Text(store.currentModelTier.sourceBadge)
                        .font(.system(size: 10, design: .monospaced))
                        .foregroundStyle(palette.inkDim)
                        .padding(.horizontal, 5)
                        .padding(.vertical, 2)
                        .background(palette.sidebar, in: RoundedRectangle(cornerRadius: 5))
                        .overlay(RoundedRectangle(cornerRadius: 5).strokeBorder(palette.border, lineWidth: 0.8))
                    Image(systemName: "chevron.down")
                        .font(.system(size: 9))
                        .foregroundStyle(palette.inkDim)
                }
                .padding(.horizontal, 8)
                .padding(.vertical, 5)
                .background(palette.surfaceHover.opacity(0.6), in: RoundedRectangle(cornerRadius: 10))
            }
            .menuStyle(.borderlessButton)
            .menuIndicator(.hidden)

            if store.isRunning {
                Button {
                    Task { await store.abortGeneration() }
                } label: {
                    Image(systemName: "stop.fill")
                        .font(.system(size: 11))
                        .foregroundStyle(palette.crimson)
                        .frame(width: 30, height: 30)
                        .background(palette.crimson.opacity(0.16), in: RoundedRectangle(cornerRadius: 10))
                }
                .buttonStyle(.plain)
                .help("中断生成")
            } else {
                let canSend = !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                Button(action: submit) {
                    Image(systemName: "arrow.up")
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(canSend ? .white : palette.inkDim)
                        .frame(width: 30, height: 30)
                        .background(
                            canSend
                                ? (store.mode == .code ? palette.amber : palette.terracotta)
                                : palette.surfaceHover,
                            in: RoundedRectangle(cornerRadius: 10)
                        )
                }
                .buttonStyle(.plain)
                .disabled(!canSend)
                .help("发送 (Enter)")
            }
        }
    }

    // MARK: - Helpers

    private func iconAction(
        _ systemName: String,
        help: String,
        disabled: Bool = false,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            Image(systemName: systemName)
                .font(.system(size: 11.5))
                .foregroundStyle(systemName == "checkmark" ? palette.sage : palette.inkDim)
                .frame(width: 24, height: 24)
                .background(palette.surfaceHover.opacity(0.5), in: RoundedRectangle(cornerRadius: 6))
        }
        .buttonStyle(.plain)
        .disabled(disabled)
        .opacity(disabled ? 0.4 : 1)
        .help(help)
    }

    private func copyToClipboard(_ text: String, id: String) {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
        copiedEntryId = id
        Task {
            try? await Task.sleep(nanoseconds: 1_500_000_000)
            if copiedEntryId == id { copiedEntryId = nil }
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
                .foregroundStyle(palette.amber)
            VStack(alignment: .leading, spacing: 2) {
                Text("需要审批 · \(request.toolName)")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(palette.ink)
                Text(request.summary)
                    .font(.system(size: 11.5))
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
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
        .background(palette.amber.opacity(0.12), in: RoundedRectangle(cornerRadius: 12))
        .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(palette.amber.opacity(0.35), lineWidth: 1))
        .frame(maxWidth: 780)
        .padding(.horizontal, 24)
        .padding(.bottom, 6)
    }

    private func errorBanner(_ errorText: String) -> some View {
        HStack(spacing: 8) {
            Image(systemName: "exclamationmark.triangle.fill")
                .foregroundStyle(palette.crimson)
            Text(errorText)
                .font(.system(size: 12))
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
        .background(palette.crimson.opacity(0.1), in: RoundedRectangle(cornerRadius: 10))
        .padding(.horizontal, 24)
        .padding(.bottom, 6)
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

/// Theme-adaptive Matrix bracket-grid vector mark rendered natively in SwiftUI.
public struct MatrixLogoView: View {
    public let size: CGFloat
    public let ink: Color
    public let accent: Color

    public init(
        size: CGFloat = 20,
        ink: Color = .primary,
        accent: Color = Color(hex: 0xD97757)
    ) {
        self.size = size
        self.ink = ink
        self.accent = accent
    }

    public var body: some View {
        Canvas { ctx, canvasSize in
            let scale = min(canvasSize.width, canvasSize.height) / 120.0
            let inkShading = GraphicsContext.Shading.color(ink)
            let accentShading = GraphicsContext.Shading.color(accent)

            var leftBracket = Path()
            leftBracket.addRoundedRect(
                in: CGRect(x: 18 * scale, y: 20 * scale, width: 12 * scale, height: 80 * scale),
                cornerSize: CGSize(width: 4 * scale, height: 4 * scale)
            )
            leftBracket.addRect(CGRect(x: 24 * scale, y: 20 * scale, width: 18 * scale, height: 12 * scale))
            leftBracket.addRect(CGRect(x: 24 * scale, y: 88 * scale, width: 18 * scale, height: 12 * scale))
            ctx.fill(leftBracket, with: inkShading)

            var rightBracket = Path()
            rightBracket.addRoundedRect(
                in: CGRect(x: 90 * scale, y: 20 * scale, width: 12 * scale, height: 80 * scale),
                cornerSize: CGSize(width: 4 * scale, height: 4 * scale)
            )
            rightBracket.addRect(CGRect(x: 78 * scale, y: 20 * scale, width: 18 * scale, height: 12 * scale))
            rightBracket.addRect(CGRect(x: 78 * scale, y: 88 * scale, width: 18 * scale, height: 12 * scale))
            ctx.fill(rightBracket, with: inkShading)

            let r = CGSize(width: 3 * scale, height: 3 * scale)
            ctx.fill(Path(roundedRect: CGRect(x: 42 * scale, y: 42 * scale, width: 15 * scale, height: 15 * scale), cornerSize: r), with: inkShading)
            ctx.fill(Path(roundedRect: CGRect(x: 63 * scale, y: 42 * scale, width: 15 * scale, height: 15 * scale), cornerSize: r), with: accentShading)
            ctx.fill(Path(roundedRect: CGRect(x: 42 * scale, y: 63 * scale, width: 15 * scale, height: 15 * scale), cornerSize: r), with: inkShading)
            ctx.fill(Path(roundedRect: CGRect(x: 63 * scale, y: 63 * scale, width: 15 * scale, height: 15 * scale), cornerSize: r), with: inkShading)
        }
        .frame(width: size, height: size)
    }
}
