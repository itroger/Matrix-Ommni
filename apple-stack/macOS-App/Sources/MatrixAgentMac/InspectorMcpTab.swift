import AgentCoreKit
import SwiftUI

extension SettingsDialog {

    // MARK: - 5. MCP Tab (moved from the Code inspector drawer for Web parity)

    var mcpView: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                VStack(alignment: .leading, spacing: 10) {
                    sectionHeader("MCP 工具服务", icon: "puzzlepiece.extension")
                    statusRow("MCP 工具总数", value: "\(store.health?.services.mcpToolsCount ?? 0)")
                    if let imageGen = store.health?.services.imageGen {
                        statusRow(
                            "图像生成",
                            value: imageGen.ok ? imageGen.model : "standby",
                            ok: imageGen.ok
                        )
                        if let error = imageGen.error, !error.isEmpty {
                            Text(error)
                                .font(.system(size: 10.5))
                                .foregroundStyle(palette.crimson)
                                .lineLimit(3)
                        }
                    }
                    if let opencode = store.health?.services.opencodeV2 {
                        statusRow(
                            "OpenCode V2",
                            value: opencode.version ?? (opencode.ok ? "online" : "offline"),
                            ok: opencode.ok
                        )
                        if let error = opencode.error, !error.isEmpty {
                            Text(error)
                                .font(.system(size: 10.5))
                                .foregroundStyle(palette.crimson)
                                .lineLimit(3)
                        }
                    }
                }
                .padding(12)
                .background(palette.surface.opacity(0.6), in: RoundedRectangle(cornerRadius: 12))
                .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(palette.border.opacity(0.85), lineWidth: 1))

                Rectangle()
                    .fill(palette.border.opacity(0.8))
                    .frame(height: 1)

                // Chat engine: Matrix Chat MCP tool registry (Web McpPanel parity)
                VStack(alignment: .leading, spacing: 10) {
                    HStack {
                        sectionHeader("Matrix Chat MCP 工具（\(store.chatMcpTools.count)）", icon: "terminal")
                        Spacer()
                        enginePill("Chat", active: store.mode == .chat)
                    }
                    Text("聊天模式加载的 MCP 工具注册表")
                        .font(.system(size: 11))
                        .foregroundStyle(palette.inkDim)
                    if store.chatMcpTools.isEmpty {
                        Text("暂无 MCP 工具注册")
                            .font(.system(size: 11.5))
                            .foregroundStyle(palette.inkDim)
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 8)
                    } else {
                        ForEach(store.chatMcpTools) { tool in
                            VStack(alignment: .leading, spacing: 4) {
                                HStack {
                                    Text(tool.name)
                                        .font(.system(size: 11.5, design: .monospaced))
                                        .foregroundStyle(palette.ink)
                                        .lineLimit(1)
                                    Spacer(minLength: 4)
                                    usagePill(tool.riskLevel, color: riskColor(tool.riskLevel))
                                }
                                Text(tool.description)
                                    .font(.system(size: 11))
                                    .foregroundStyle(palette.inkDim)
                                    .lineLimit(3)
                            }
                            .padding(8)
                            .background(palette.canvas.opacity(0.5), in: RoundedRectangle(cornerRadius: 8))
                        }
                    }
                }
                .padding(12)
                .background(palette.surface.opacity(0.6), in: RoundedRectangle(cornerRadius: 12))
                .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(palette.border.opacity(0.85), lineWidth: 1))

                // Code engine: OpenCode MCP servers (Web McpPanel parity)
                VStack(alignment: .leading, spacing: 10) {
                    HStack {
                        sectionHeader("OpenCode MCP 服务器（\(store.opencodeMcpServers.count)）", icon: "server.rack")
                        Spacer()
                        enginePill("Code", active: store.mode == .code)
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
                    Text("代码模式读取 OpenCode 的 MCP 配置，而非 Matrix Chat 注册表")
                        .font(.system(size: 11))
                        .foregroundStyle(palette.inkDim)
                    if store.opencodeMcpServers.isEmpty {
                        Text("暂无 OpenCode MCP 服务器")
                            .font(.system(size: 11.5))
                            .foregroundStyle(palette.inkDim)
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 8)
                    } else {
                        ForEach(store.opencodeMcpServers) { server in
                            VStack(alignment: .leading, spacing: 4) {
                                HStack {
                                    Text(server.title ?? server.name)
                                        .font(.system(size: 11.5, design: .monospaced))
                                        .foregroundStyle(palette.ink)
                                        .lineLimit(1)
                                    Spacer(minLength: 4)
                                    usagePill(server.status, color: statusColor(server.status))
                                }
                                if server.title != nil {
                                    Text(server.name)
                                        .font(.system(size: 11))
                                        .foregroundStyle(palette.inkDim)
                                        .lineLimit(1)
                                }
                            }
                            .padding(8)
                            .background(palette.canvas.opacity(0.5), in: RoundedRectangle(cornerRadius: 8))
                        }
                    }
                }
                .padding(12)
                .background(palette.surface.opacity(0.6), in: RoundedRectangle(cornerRadius: 12))
                .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(palette.border.opacity(0.85), lineWidth: 1))

                Rectangle()
                    .fill(palette.border.opacity(0.8))
                    .frame(height: 1)

                VStack(alignment: .leading, spacing: 10) {
                    sectionHeader("本会话工具调用", icon: "wrench.and.screwdriver")
                    if toolUsage.isEmpty {
                        Text("当前会话还没有工具调用记录。")
                            .font(.system(size: 11.5))
                            .foregroundStyle(palette.inkDim)
                    } else {
                        ForEach(toolUsage) { summary in
                            HStack(spacing: 8) {
                                Text(summary.name)
                                    .font(.system(size: 11.5, design: .monospaced))
                                    .foregroundStyle(palette.inkMuted)
                                    .lineLimit(1)
                                Spacer(minLength: 4)
                                if summary.running > 0 {
                                    usagePill("运行 \(summary.running)", color: palette.inkDim)
                                }
                                if summary.success > 0 {
                                    usagePill("成功 \(summary.success)", color: palette.sage)
                                }
                                if summary.failed > 0 {
                                    usagePill("失败 \(summary.failed)", color: palette.crimson)
                                }
                            }
                            .padding(.horizontal, 8)
                            .padding(.vertical, 5)
                            .background(palette.canvas.opacity(0.5), in: RoundedRectangle(cornerRadius: 8))
                        }
                    }
                }
                .padding(12)
                .background(palette.surface.opacity(0.6), in: RoundedRectangle(cornerRadius: 12))
                .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(palette.border.opacity(0.85), lineWidth: 1))
            }
            .padding(12)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    // MARK: - Shared pieces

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

    private func sectionHeader(_ title: String, icon: String) -> some View {
        Label(title, systemImage: icon)
            .font(.system(size: 12, weight: .semibold))
            .foregroundStyle(palette.ink)
    }

    private func statusRow(_ title: String, value: String, ok: Bool? = nil) -> some View {
        HStack {
            Text(title)
                .font(.system(size: 11.5))
                .foregroundStyle(palette.inkMuted)
            Spacer()
            HStack(spacing: 5) {
                if let ok {
                    Circle()
                        .fill(ok ? palette.sage : palette.crimson)
                        .frame(width: 6, height: 6)
                }
                Text(value)
                    .font(.system(size: 11, design: .monospaced))
                    .foregroundStyle(palette.ink)
            }
        }
    }

    private func usagePill(_ text: String, color: Color) -> some View {
        Text(text)
            .font(.system(size: 10, design: .monospaced))
            .foregroundStyle(color)
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(color.opacity(0.12), in: Capsule())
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

    /// Small engine tag mirroring the Web panel's Chat/Code badge.
    private func enginePill(_ label: String, active: Bool) -> some View {
        Text(active ? "\(label) · 当前引擎" : label)
            .font(.system(size: 10, design: .monospaced))
            .foregroundStyle(active ? palette.terracottaFg : palette.inkDim)
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(active ? palette.terracotta.opacity(0.75) : palette.inkDim.opacity(0.12), in: Capsule())
    }
}
