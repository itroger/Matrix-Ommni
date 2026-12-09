import AgentCoreKit
import SwiftUI

/// Native macOS right-side drawer for Code mode, mirroring the Chat-mode
/// `SettingsDialog` so both surfaces expose symmetric capability access:
/// 变更: OpenCode per-file diffs rendered through the shared
/// `DiffDetailView` kernel (same as iOS / Web). MCP tool telemetry lives
/// in the settings dialog (`SettingsDialog` MCP section).
public struct CodeInspectorPanel: View {
    @Bindable var store: OmniSessionStore
    let palette: ClaudePalette
    let onClose: () -> Void

    @State private var selectedFilePath: String?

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

    public var body: some View {
        VStack(spacing: 0) {
            headerBar
            Divider().overlay(palette.border)
            diffsView
        }
        .background(palette.sidebar)
    }

    // MARK: - Header

    private var headerBar: some View {
        HStack(spacing: 6) {
            HStack(spacing: 4) {
                Image(systemName: "plus.forwardslash.minus")
                    .font(.system(size: 10.5))
                Text("变更 (\(sessionDiffs.count))")
                    .font(.system(size: 11.5, weight: .semibold))
            }
            .padding(.horizontal, 7)
            .padding(.vertical, 5)
            .foregroundStyle(palette.ink)
            .background(palette.canvas, in: RoundedRectangle(cornerRadius: 9))
            .overlay(RoundedRectangle(cornerRadius: 9).strokeBorder(palette.border, lineWidth: 1))

            Spacer(minLength: 4)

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
}
