import AgentCoreKit
import SwiftUI

extension MainWorkbenchView {

    private var groupedSessions: [(bucket: HistoryBucket, items: [Session])] {
        var map: [HistoryBucket: [Session]] = [:]
        for s in store.modeSessions {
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
                    historySearchOpen = true
                } label: {
                    Image(systemName: "magnifyingglass")
                        .font(.system(size: 12))
                        .foregroundStyle(palette.inkDim)
                        .frame(width: 26, height: 26)
                }
                .buttonStyle(.wideHitPlain)
                .help("搜索历史对话 (⌘K)")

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

            // New Chat — flat Codex-style row (Web parity)
            let isNewChatActive = store.activeSession == nil
            Button {
                store.startNewSession()
                inputFocused = true
            } label: {
                HStack(spacing: 9) {
                    Image(systemName: "square.and.pencil")
                        .font(.system(size: 13, weight: .regular))
                        .foregroundStyle(hoveredNewChat || isNewChatActive ? palette.ink : palette.inkDim)
                    Text("新建对话")
                        .font(.system(size: 12.5, weight: .medium))
                        .foregroundStyle(isNewChatActive ? palette.ink : palette.inkMuted)
                    Spacer(minLength: 4)
                }
                .padding(.horizontal, 10)
                .frame(height: 36)
                .frame(maxWidth: .infinity)
                .background(
                    isNewChatActive
                        ? palette.surfaceActive.opacity(0.9)
                        : (hoveredNewChat ? palette.surfaceActive.opacity(0.75) : Color.clear),
                    in: RoundedRectangle(cornerRadius: 9)
                )
            }
            .buttonStyle(.wideHitPlain)
            .onHover { hoveredNewChat = $0 }
            .help("新建对话")
            .padding(.horizontal, 10)
            .padding(.bottom, 8)

            // Time-Grouped History Rail
            ScrollView {
                if groupedSessions.isEmpty {
                    Text("暂无对话记录")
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

            // Bottom Settings & Runtime Status Icons
            // (Web parity: hover the pulse icon to reveal all service states,
            // click it to refresh; the gear opens the settings dialog.)
            HStack(spacing: 4) {
                Spacer()

                // Compact Runtime Status Icon + Hover Popover
                Button {
                    Task { await store.refreshAll() }
                } label: {
                    Image(systemName: "waveform.path.ecg")
                        .font(.system(size: 12))
                        .foregroundStyle(
                            store.connectionState == .connected
                                ? palette.sage
                                : store.connectionState == .reconnecting
                                    ? palette.amber
                                    : palette.inkDim
                        )
                        .frame(width: 26, height: 26)
                }
                .buttonStyle(.wideHitPlain)
                .help("运行时状态（点击刷新后端健康状态）")
                .onHover { isOver in
                    withAnimation(.easeInOut(duration: 0.15)) {
                        runtimeStatusHovered = isOver
                    }
                }
                .overlay(alignment: .bottomLeading) {
                    if runtimeStatusHovered {
                        runtimeStatusPanel
                            .offset(y: -34)
                            .transition(.opacity)
                    }
                }

                Button {
                    settingsOpen = true
                } label: {
                    Image(systemName: "gearshape")
                        .font(.system(size: 12))
                        .foregroundStyle(palette.inkDim)
                        .frame(width: 26, height: 26)
                }
                .buttonStyle(.wideHitPlain)
                .help("设置（记忆 / 工作流 / 知识库 / 协作 / 观测 / 日志）")
            }
            .padding(10)
        }
        .background(palette.sidebar)
    }

    private var mlxRuntimeText: String {
        guard let services = store.health?.services, services.isMlxReady else { return "standby" }
        return "online · \(services.mlxChannelLabel)"
    }

    private var mlxRuntimeDetail: String {
        let services = store.health?.services
        let local = services?.mlxLocalReady == true ? "online" : "standby"
        let vlm = services?.mlxVlmReady == true ? "online" : "standby"
        return "文本 (:8081) \(local) · VLM (:8082) \(vlm)"
    }

    /// Floating panel shown above the runtime pulse icon on hover,
    /// mirroring the Web sidebar's runtime status popover.
    private var runtimeStatusPanel: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text("Runtime 服务状态")
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(palette.ink)
                Spacer()
                // Web parity: Code mode counts OpenCode MCP servers,
                // Chat mode counts Matrix registry tools.
                Text("\(store.mode == .code ? store.opencodeMcpServers.count : store.chatMcpTools.count) MCP")
                    .font(.system(size: 10, design: .monospaced))
                    .foregroundStyle(palette.inkDim)
            }

            VStack(alignment: .leading, spacing: 6) {
                statusRow(
                    label: "连接",
                    color: store.connectionState == .connected
                        ? palette.sage
                        : store.connectionState == .reconnecting ? palette.amber : palette.inkDim,
                    text: store.connectionState == .connected
                        ? "online"
                        : store.connectionState == .reconnecting ? "reconnecting" : "offline"
                )
                statusRow(
                    label: "MLX",
                    color: store.health?.services.isMlxReady == true ? palette.sage : palette.inkDim,
                    text: mlxRuntimeText
                )
                .help(mlxRuntimeDetail)
                // Web parity: PG19 shows crimson when the database is down.
                statusRow(
                    label: "PG19",
                    color: store.health?.services.postgres.ok == true ? palette.sage : palette.crimson,
                    text: store.health?.services.postgres.ok == true ? "online" : "offline"
                )
                statusRow(
                    label: "OpenCode",
                    color: store.health?.services.opencodeV2.ok == true ? palette.sage : palette.inkDim,
                    text: store.health?.services.opencodeV2.version
                        ?? (store.health?.services.opencodeV2.ok == true ? "on" : "off")
                )
                statusRow(
                    label: "IMG",
                    color: store.health?.services.imageGen?.ok == true ? palette.sage : palette.inkDim,
                    text: store.health?.services.imageGen?.ok == true ? "online" : "standby"
                )
                // Web parity: the image-gen model + error surfaces in a tooltip.
                .help(
                    store.health?.services.imageGen.map { flag in
                        "图像生成 · \(flag.model)" + (flag.error.map { " · \($0)" } ?? "")
                    } ?? "图像生成服务 (infra/mlx-imagegen :8083)"
                )
                // Web parity: neural embeddings show green, degraded
                // local-fallback shows amber.
                statusRow(
                    label: "EMB",
                    color: store.health?.services.embedding?.mode == "neural" ? palette.sage : palette.amber,
                    text: store.health?.services.embedding?.mode == "neural" ? "online" : "fallback"
                )
                .help(
                    store.health?.services.embedding.map { flag in
                        "向量检索 · \(flag.model)" + (flag.mode == "neural" ? "" : " · 本地降级特征哈希")
                    } ?? "向量检索服务 (MLX Swift embeddings)"
                )
            }
        }
        .padding(12)
        .frame(width: 230, alignment: .leading)
        // Elevated solid card: `surfaceHover` reads clearly over both the
        // sidebar (#141311) and the chat canvas (#1a1916); a solid
        // `borderStrong` outline separates it from the content beneath.
        .background(palette.surfaceHover, in: RoundedRectangle(cornerRadius: 11))
        .overlay(
            RoundedRectangle(cornerRadius: 11)
                .strokeBorder(palette.borderStrong, lineWidth: 1)
        )
        .shadow(color: .black.opacity(0.35), radius: 12, y: 4)
        .compositingGroup()
    }

    private func statusRow(label: String, color: Color, text: String) -> some View {
        HStack {
            HStack(spacing: 6) {
                Circle()
                    .fill(color)
                    .frame(width: 6, height: 6)
                Text(label)
            }
            .font(.system(size: 10, design: .monospaced))
            .foregroundStyle(palette.ink)
            Spacer()
            Text(text)
                .font(.system(size: 10, design: .monospaced))
                .foregroundStyle(palette.inkMuted)
        }
    }

    private func sessionRow(_ session: Session) -> some View {
        let active = store.activeSession?.id == session.id
        let hovered = hoveredSessionId == session.id

        return Button {
            Task { await store.selectSession(session.id) }
        } label: {
            HStack(spacing: 7) {
                HStack(spacing: 8) {
                    Text(session.title.isEmpty ? String(session.id.prefix(8)) : session.title)
                        .font(.system(size: 13, weight: active ? .medium : .regular))
                        .foregroundStyle(active ? palette.ink : palette.inkMuted)
                        .lineLimit(1)
                    Spacer(minLength: 4)
                }

                // Fixed slot so hovering never changes the row's height
                // (no list jitter, same fix as the Web sidebar).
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
