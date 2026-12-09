import AgentCoreKit
import SwiftUI

extension MainWorkbenchView {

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
    // MARK: - Left Claude-Style Sidebar

    var sidebarRail: some View {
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
                .buttonStyle(.wideHitPlain)
                .help("收起侧边栏 (⌘B)")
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
                .buttonStyle(.wideHitPlain)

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
                        .buttonStyle(.wideHitPlain)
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

            // Bottom Settings Entry + Compact Runtime Telemetry Pill
            // (Web parity: the sidebar-bottom gear opens the settings dialog).
            VStack(spacing: 8) {
                HStack {
                    Button {
                        settingsOpen = true
                    } label: {
                        Image(systemName: "gearshape")
                            .font(.system(size: 12))
                            .foregroundStyle(palette.inkDim)
                            .frame(width: 26, height: 26)
                            .background(palette.surface.opacity(0.65), in: RoundedRectangle(cornerRadius: 8))
                            .overlay(
                                RoundedRectangle(cornerRadius: 8)
                                    .strokeBorder(palette.border.opacity(0.85), lineWidth: 1)
                            )
                    }
                    .buttonStyle(.wideHitPlain)
                    .help("设置（记忆 / 工作流 / 知识库 / 协作 / 观测 / 日志）")
                    Spacer()
                }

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
                        // Web parity: Code mode counts OpenCode MCP servers,
                        // Chat mode counts Matrix registry tools.
                        Text("\(store.mode == .code ? store.opencodeMcpServers.count : store.chatMcpTools.count) MCP")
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
                    // Web parity: the telemetry pill shows `IMG: online/standby`
                    // with the image-gen model + error in the tooltip.
                    HStack {
                        Text("IMG: \(store.health?.services.imageGen?.ok == true ? "online" : "standby")")
                            .help(
                                store.health?.services.imageGen.map { flag in
                                    "图像生成 · \(flag.model)" + (flag.error.map { " · \($0)" } ?? "")
                                } ?? "图像生成服务 (infra/mlx-imagegen :8082)"
                            )
                        Spacer()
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
                .buttonStyle(.wideHitPlain)
                .help("点击刷新后端运行状态")
            }
            .padding(10)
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
        .buttonStyle(.wideHitPlain)
    }

    private func sessionRow(_ session: OmniSession) -> some View {
        let active = store.activeSession?.id == session.id
        let hovered = hoveredSessionId == session.id
        let isCode = session.mode == .code

        return Button {
            Task { await store.selectSession(session.id) }
        } label: {
            HStack(spacing: 7) {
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

                // The ⋯ menu and the relative time cross-fade in a fixed slot so
                // hovering never changes the row's height (no list jitter, same
                // fix as the Web sidebar).
                ZStack {
                    if active {
                        Text(
                            HistoryBucket.relativeTime(
                                for: session.updatedAt.isEmpty ? session.createdAt : session.updatedAt
                            )
                        )
                        .font(.system(size: 10, design: .monospaced))
                        .foregroundStyle(palette.inkDim)
                        .opacity(hovered ? 0 : 1)
                    }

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
                    .opacity(hovered ? 1 : 0)
                    .disabled(!hovered)
                }
                .frame(width: 24)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 7)
            .frame(height: 40)
            .frame(maxWidth: .infinity)
            .background(
                active
                    ? palette.surfaceActive
                    : (hovered ? palette.surfaceActive.opacity(0.75) : Color.clear),
                in: RoundedRectangle(cornerRadius: 10)
            )
        }
        .buttonStyle(.wideHitPlain)
        .onHover { isOver in
            hoveredSessionId = isOver ? session.id : (hoveredSessionId == session.id ? nil : hoveredSessionId)
        }
    }

}
