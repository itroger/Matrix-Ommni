import AgentCoreKit
import SwiftUI

extension SettingsDialog {

    // MARK: - 5. MCP Tab (moved from the Code inspector drawer for Web parity)

    var mcpView: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                // Service health: tool gateway + image generation + OpenCode V2
                mcpSection("MCP 工具服务", subtitle: "工具网关与配套服务健康状态") {
                    statusRow("MCP 工具总数", value: "\(store.health?.services.mcpToolsCount ?? 0)")
                    if let imageGen = store.health?.services.imageGen {
                        statusRow(
                            "图像生成",
                            value: imageGen.ok ? imageGen.model : "standby",
                            ok: imageGen.ok,
                            error: imageGen.error
                        )
                    }
                    if let opencode = store.health?.services.opencodeV2 {
                        statusRow(
                            "OpenCode V2",
                            value: opencode.version ?? (opencode.ok ? "online" : "offline"),
                            ok: opencode.ok,
                            error: opencode.error
                        )
                    }
                }

                // Chat engine: Matrix Chat MCP tool registry (Web McpPanel parity)
                mcpSection("Matrix Chat MCP 工具（\(store.chatMcpTools.count)）", subtitle: "聊天模式加载的 MCP 工具注册表") {
                    HStack {
                        Spacer()
                        engineBadge(.chat)
                    }
                    if store.chatMcpTools.isEmpty {
                        emptyState("暂无 MCP 工具注册")
                    } else {
                        ForEach(store.chatMcpTools) { tool in
                            VStack(alignment: .leading, spacing: 4) {
                                HStack {
                                    Text(tool.name)
                                        .font(.system(size: 11.5, weight: .semibold, design: .monospaced))
                                        .foregroundStyle(palette.ink)
                                        .lineLimit(1)
                                        .truncationMode(.middle)
                                    Spacer(minLength: 8)
                                    badge(tool.riskLevel, tint: riskColor(tool.riskLevel))
                                }
                                Text(tool.description)
                                    .font(.system(size: 11))
                                    .foregroundStyle(palette.inkDim)
                                    .lineLimit(3)
                            }
                            .padding(10)
                            .background(palette.canvas.opacity(0.6), in: RoundedRectangle(cornerRadius: 8))
                            .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(palette.border, lineWidth: 1))
                        }
                    }
                }

                // Code engine: OpenCode MCP servers (Web McpPanel parity)
                mcpSection("OpenCode MCP 服务器", subtitle: "代码模式读取 OpenCode 的 MCP 配置，而非 Matrix Chat 注册表") {
                    HStack(spacing: 6) {
                        Spacer()
                        engineBadge(.code)
                        Button {
                            Task { await store.refreshMcpCatalog() }
                        } label: {
                            Image(systemName: "arrow.clockwise")
                                .font(.system(size: 10.5))
                                .foregroundStyle(palette.inkDim)
                        }
                        .buttonStyle(.plain)
                        .help("重新加载")
                    }
                    if store.isLoadingMcpServers {
                        Text("加载 OpenCode MCP 服务器中...")
                            .font(.system(size: 11.5, design: .monospaced))
                            .foregroundStyle(palette.inkDim)
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 16)
                    } else if store.opencodeMcpServers.isEmpty {
                        emptyState("暂无 OpenCode MCP 服务器")
                    } else {
                        ForEach(store.opencodeMcpServers) { server in
                            VStack(alignment: .leading, spacing: 4) {
                                HStack {
                                    Text(server.title ?? server.name)
                                        .font(.system(size: 11.5, weight: .semibold, design: .monospaced))
                                        .foregroundStyle(palette.ink)
                                        .lineLimit(1)
                                        .truncationMode(.middle)
                                    Spacer(minLength: 8)
                                    badge(server.status, tint: statusColor(server.status))
                                }
                                if server.title != nil {
                                    Text(server.name)
                                        .font(.system(size: 11))
                                        .foregroundStyle(palette.inkDim)
                                        .lineLimit(1)
                                }
                            }
                            .padding(10)
                            .background(palette.canvas.opacity(0.6), in: RoundedRectangle(cornerRadius: 8))
                            .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(palette.border, lineWidth: 1))
                        }
                    }
                }

                // Session tool usage (Web McpPanel "本会话工具调用" parity)
                mcpSection("本会话工具调用", subtitle: "当前会话中各工具的调用统计") {
                    if toolUsage.isEmpty {
                        Text("当前会话还没有工具调用记录。")
                            .font(.system(size: 11.5))
                            .foregroundStyle(palette.inkDim)
                            .padding(.vertical, 8)
                    } else {
                        ForEach(toolUsage) { summary in
                            HStack(spacing: 8) {
                                Text(summary.name)
                                    .font(.system(size: 11.5, design: .monospaced))
                                    .foregroundStyle(palette.inkMuted)
                                    .lineLimit(1)
                                    .truncationMode(.middle)
                                Spacer(minLength: 8)
                                if summary.running > 0 {
                                    badge("运行 \(summary.running)", tint: palette.inkMuted, muted: true)
                                }
                                if summary.success > 0 {
                                    badge("成功 \(summary.success)", tint: palette.sage)
                                }
                                if summary.failed > 0 {
                                    badge("失败 \(summary.failed)", tint: palette.crimson)
                                }
                            }
                            .padding(.horizontal, 10)
                            .padding(.vertical, 6)
                            .background(palette.canvas.opacity(0.6), in: RoundedRectangle(cornerRadius: 8))
                            .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(palette.border, lineWidth: 1))
                        }
                    }
                }
            }
            .padding(14)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    // MARK: - Shared pieces

    /// Section card mirroring the Web `McpPanel` `<section>`: solid surface
    /// background, 1pt border, rounded-xl corners, `p-3` inner padding.
    private func mcpSection<Content: View>(
        _ title: String,
        subtitle: String,
        @ViewBuilder content: () -> Content
    ) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            VStack(alignment: .leading, spacing: 2) {
                Text(title)
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(palette.ink)
                Text(subtitle)
                    .font(.system(size: 11))
                    .foregroundStyle(palette.inkDim)
            }
            .padding(.bottom, 2)
            VStack(alignment: .leading, spacing: 8) {
                content()
            }
        }
        .padding(12)
        .background(palette.surface, in: RoundedRectangle(cornerRadius: 12))
        .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(palette.border, lineWidth: 1))
    }

    private struct ToolUsageSummary: Identifiable {
        let name: String
        var id: String { name }
        var running = 0
        var success = 0
        var failed = 0

        var total: Int { running + success + failed }
    }

    /// Per-tool call counts aggregated across the active transcript.
    private var toolUsage: [ToolUsageSummary] {
        var map: [String: ToolUsageSummary] = [:]
        for tool in store.transcript.flatMap(\.tools) {
            var summary = map[tool.toolName] ?? ToolUsageSummary(name: tool.toolName)
            switch tool.status {
            case .running: summary.running += 1
            case .success: summary.success += 1
            case .error: summary.failed += 1
            }
            map[tool.toolName] = summary
        }
        return map.values.sorted { $0.total > $1.total }
    }

    /// Web `McpPanel.StatusRow` parity: label + value with health dot, wrapped
    /// in a bordered canvas card with the error message inside.
    private func statusRow(_ title: String, value: String, ok: Bool? = nil, error: String? = nil) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack {
                Text(title)
                    .font(.system(size: 11.5))
                    .foregroundStyle(palette.inkMuted)
                Spacer(minLength: 8)
                HStack(spacing: 6) {
                    if let ok {
                        Circle()
                            .fill(ok ? palette.sage : palette.crimson)
                            .frame(width: 6, height: 6)
                    }
                    Text(value)
                        .font(.system(size: 11, design: .monospaced))
                        .foregroundStyle(palette.ink)
                        .lineLimit(1)
                        .truncationMode(.middle)
                }
            }
            if let error, !error.isEmpty {
                Text(error)
                    .font(.system(size: 10.5))
                    .foregroundStyle(palette.crimson)
                    .lineLimit(3)
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .background(palette.canvas.opacity(0.6), in: RoundedRectangle(cornerRadius: 8))
        .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(palette.border, lineWidth: 1))
    }

    /// Web `McpPanel` empty state parity: centered terminal glyph + caption.
    private func emptyState(_ text: String) -> some View {
        VStack(spacing: 8) {
            Image(systemName: "terminal")
                .font(.system(size: 14))
                .foregroundStyle(palette.inkDim)
            Text(text)
                .font(.system(size: 11.5, weight: .medium))
                .foregroundStyle(palette.inkMuted)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 16)
    }

    /// Web `Badge` parity: rounded-md, medium (not monospaced) type, tinted
    /// 15% fill with a 30% border. `muted` uses the surface/border/ink-muted
    /// trio like the Web `muted` variant.
    private func badge(_ text: String, tint: Color, muted: Bool = false) -> some View {
        Text(text)
            .font(.system(size: 11, weight: .medium))
            .tracking(0.3)
            .foregroundStyle(muted ? palette.inkMuted : tint)
            .padding(.horizontal, 8)
            .padding(.vertical, 2)
            .background(muted ? palette.surface : tint.opacity(0.15), in: RoundedRectangle(cornerRadius: 6))
            .overlay(
                RoundedRectangle(cornerRadius: 6)
                    .strokeBorder(muted ? palette.border : tint.opacity(0.3), lineWidth: 1)
            )
    }

    /// Danger for high/critical, warning for medium, success otherwise —
    /// the same mapping as the Web `McpPanel` risk badge.
    private func riskColor(_ riskLevel: String) -> Color {
        switch riskLevel.lowercased() {
        case "high", "critical": return palette.crimson
        case "medium": return palette.amber
        default: return palette.sage
        }
    }

    /// Success for connected, danger for failed/needs_auth, warning for the
    /// pending/disabled states — the same mapping as the Web `McpPanel`
    /// status badge.
    private func statusColor(_ status: String) -> Color {
        switch status.lowercased() {
        case "connected": return palette.sage
        case "failed", "needs_auth", "needsauth": return palette.crimson
        default: return palette.amber
        }
    }

    /// Web engine `Badge` parity: active Chat reads "当前引擎" on a terracotta
    /// badge, active Code on amber; the inactive engine shows its plain name
    /// in the muted style.
    private func engineBadge(_ engine: InteractionMode) -> some View {
        let active = store.mode == engine
        let tint: Color = engine == .chat ? palette.terracotta : palette.amber
        return badge(
            active ? "当前引擎" : engine == .chat ? "Chat" : "Code",
            tint: tint,
            muted: !active
        )
    }
}
