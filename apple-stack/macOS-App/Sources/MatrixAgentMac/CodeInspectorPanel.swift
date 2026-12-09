import AgentCoreKit
import SwiftUI

public enum CodeInspectorTab: String, CaseIterable, Identifiable {
    case diffs = "变更"
    case mcp = "MCP"

    public var id: String { rawValue }

    public var iconName: String {
        switch self {
        case .diffs: return "plus.forwardslash.minus"
        case .mcp: return "puzzlepiece.extension"
        }
    }
}

/// Native macOS right-side drawer for Code mode, mirroring the Chat-mode
/// `SettingsDialog` so both surfaces expose symmetric Mastra capability access:
/// - 变更: OpenCode per-file diffs rendered through the shared
///   `DiffDetailView` kernel (same as iOS / Web).
/// - MCP: MCP tool telemetry and per-tool usage of the active session.
public struct CodeInspectorPanel: View {
    @Bindable var store: OmniSessionStore
    @Binding var activeTab: CodeInspectorTab
    let palette: ClaudePalette
    let onClose: () -> Void

    @State private var selectedFilePath: String?
    @State private var refreshingHealth = false

    /// Latest diff per file, in first-appearance order. The store keeps one
    /// payload per file per assistant turn; the drawer shows the freshest
    /// version of each touched file.
    private var sessionDiffs: [CodeDiffPayload] {
        var order: [String] = []
        var latest: [String: CodeDiffPayload] = [:]
        for entry in store.transcript {
            for diff in entry.diffs {
                if latest[diff.filePath] == nil { order.append(diff.filePath) }
                latest[diff.filePath] = diff
            }
        }
        return order.compactMap { latest[$0] }
    }

    private var selectedDiff: CodeDiffPayload? {
        if let path = selectedFilePath,
           let hit = sessionDiffs.first(where: { $0.filePath == path }) {
            return hit
        }
        return sessionDiffs.first
    }

    private struct ToolUsageSummary: Identifiable {
        let name: String
        var id: String { name }
        var running = 0
        var success = 0
        var failed = 0

        var total: Int { running + success + failed }
    }

    /// Per-tool call counts aggregated across the active Code transcript.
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

    public var body: some View {
        VStack(spacing: 0) {
            headerBar
            Divider().overlay(palette.border)

            switch activeTab {
            case .diffs:
                diffsView
            case .mcp:
                mcpView
            }
        }
        .background(palette.sidebar)
    }

    // MARK: - Header

    private var headerBar: some View {
        HStack(spacing: 6) {
            HStack(spacing: 2) {
                ForEach(CodeInspectorTab.allCases) { tab in
                    let selected = activeTab == tab
                    Button {
                        withAnimation(.easeInOut(duration: 0.14)) { activeTab = tab }
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: tab.iconName)
                                .font(.system(size: 10.5))
                            Text(tab.rawValue)
                                .font(.system(size: 11.5, weight: selected ? .semibold : .medium))
                        }
                        .padding(.horizontal, 7)
                        .padding(.vertical, 5)
                        .foregroundStyle(selected ? palette.ink : palette.inkDim)
                        .background(selected ? palette.surface : Color.clear, in: RoundedRectangle(cornerRadius: 7))
                    }
                    .buttonStyle(.wideHitPlain)
                }
            }
            .padding(3)
            .background(palette.canvas, in: RoundedRectangle(cornerRadius: 9))
            .overlay(RoundedRectangle(cornerRadius: 9).strokeBorder(palette.border, lineWidth: 1))

            Spacer(minLength: 4)

            Button {
                refreshingHealth = true
                Task {
                    await store.refreshAll()
                    refreshingHealth = false
                }
            } label: {
                Image(systemName: "arrow.clockwise")
                    .font(.system(size: 11))
                    .foregroundStyle(palette.inkDim)
                    .frame(width: 26, height: 26)
                    .background(palette.surfaceHover.opacity(0.6), in: RoundedRectangle(cornerRadius: 7))
            }
            .buttonStyle(.wideHitPlain)
            .help("刷新运行状态")
            .disabled(refreshingHealth)

            Button(action: onClose) {
                Image(systemName: "xmark")
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(palette.inkDim)
                    .frame(width: 26, height: 26)
                    .background(palette.surfaceHover.opacity(0.6), in: RoundedRectangle(cornerRadius: 7))
            }
            .buttonStyle(.wideHitPlain)
            .help("关闭右侧面板")
        }
        .padding(.horizontal, 12)
        .frame(height: 50)
    }

    // MARK: - Diffs

    private var diffsView: some View {
        Group {
            if sessionDiffs.isEmpty {
                VStack(spacing: 10) {
                    Image(systemName: "doc.badge.ellipsis")
                        .font(.system(size: 26))
                        .foregroundStyle(palette.inkDim)
                    Text("当前会话暂无代码变更")
                        .font(.system(size: 13, weight: .medium))
                        .foregroundStyle(palette.inkMuted)
                    Text("OpenCode 修改工作区文件后，diff 会实时出现在这里。")
                        .font(.system(size: 11.5))
                        .foregroundStyle(palette.inkDim)
                        .multilineTextAlignment(.center)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                HSplitView {
                    fileList
                        .frame(minWidth: 140, idealWidth: 170, maxWidth: 240)
                    diffDetail
                        .frame(minWidth: 220, maxWidth: .infinity, maxHeight: .infinity)
                }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private var fileList: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 4) {
                ForEach(sessionDiffs) { diff in
                    let selected = diff.filePath == selectedDiff?.filePath
                    Button {
                        selectedFilePath = diff.filePath
                    } label: {
                        HStack(spacing: 6) {
                            Image(systemName: "doc.badge.gearshape")
                                .font(.system(size: 10))
                                .foregroundStyle(palette.amber)
                            Text((diff.filePath as NSString).lastPathComponent)
                                .font(.system(size: 11.5, weight: selected ? .semibold : .regular, design: .monospaced))
                                .foregroundStyle(selected ? palette.ink : palette.inkMuted)
                                .lineLimit(1)
                            Spacer(minLength: 0)
                        }
                        .padding(.horizontal, 8)
                        .padding(.vertical, 6)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(
                            selected ? palette.surfaceActive : Color.clear,
                            in: RoundedRectangle(cornerRadius: 8)
                        )
                    }
                    .buttonStyle(.wideHitPlain)
                    .help(diff.filePath)
                }
            }
            .padding(6)
        }
        .frame(maxHeight: .infinity)
        .background(palette.canvas.opacity(0.45))
    }

    private var diffDetail: some View {
        ScrollView {
            if let diff = selectedDiff {
                VStack(alignment: .leading, spacing: 10) {
                    Text(diff.filePath)
                        .font(.system(size: 10.5, design: .monospaced))
                        .foregroundStyle(palette.inkDim)
                        .lineLimit(2)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    DiffDetailView(diff: diff)
                }
                .padding(12)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    // MARK: - MCP

    private var mcpView: some View {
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
}
