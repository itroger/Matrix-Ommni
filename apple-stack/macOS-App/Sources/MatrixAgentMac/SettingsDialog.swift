import AgentCoreKit
import AppKit
import SwiftUI

/// Sections of the settings dialog — mirrors the Web workbench's
/// `SettingsSection` (设置 dialog opened from the sidebar gear).
public enum SettingsSection: String, CaseIterable, Identifiable {
    case memory = "记忆"
    case workflows = "工作流"
    case rag = "知识库"
    case network = "协作"
    case mcp = "MCP"
    case observability = "观测"
    case logs = "日志"

    public var id: String { rawValue }

    /// Sub-caption shown under the label in the left section nav — same copy
    /// as the Web `SettingsDialog` SECTIONS hints.
    public var hint: String {
        switch self {
        case .memory: return "用户画像与长期语义记忆"
        case .workflows: return "晨报与项目巡检流程"
        case .rag: return "本地文档入库与语义检索"
        case .network: return "多智能体委派协作"
        case .mcp: return "工具注册表与 OpenCode 服务器"
        case .observability: return "Evals 质量评分与链路追踪"
        case .logs: return "服务端运行日志流"
        }
    }

    public var iconName: String {
        switch self {
        case .memory: return "brain.head.profile"
        case .workflows: return "arrow.triangle.branch"
        case .rag: return "books.vertical"
        case .network: return "point.3.connected.trianglepath.dotted"
        case .mcp: return "puzzlepiece.extension"
        case .observability: return "waveform.path.ecg"
        case .logs: return "terminal"
        }
    }
}

/// Claude-style centered settings dialog — the macOS counterpart of the Web
/// workbench's `SettingsDialog.tsx`. Hosts all capability panels
/// (Memory / Workflows / Knowledge Base / Agent Network / MCP /
/// Observability / Logs) behind a left section nav, so the right inspector
/// stays focused on the active conversation diff.
public struct SettingsDialog: View {
    @Bindable var store: OmniSessionStore
    @Binding var activeTab: SettingsSection
    let palette: ClaudePalette
    let onClose: () -> Void

    // Memory state
    @State var workingMemory = ""
    @State var loadingMemory = false
    @State var savingMemory = false
    @State var memoryBanner: String?
    @State var memoryQuery = ""
    @State var searchingMemory = false
    @State var memoryHits: [MemorySearchHit] = []
    @State var memorySearchedOnce = false

    // Workflows state
    @State var workflows: [WorkflowSummary] = []
    @State var loadingWorkflows = false
    @State var runningWorkflowId: String?
    @State var resumingWorkflow = false
    @State var lastWorkflowRun: WorkflowRunResult?
    @State var customNoteTitle = ""

    // RAG state
    @State var ragStats = RagStats()
    @State var ragDocuments: [RagDocumentSummary] = []
    @State var loadingRag = false
    @State var ragPathInput = ""
    @State var ingestingRag = false
    @State var ragBanner: String?
    @State var showTextIngest = false
    @State var ragNoteTitle = ""
    @State var ragNoteContent = ""
    @State var ragQuery = ""
    @State var searchingRag = false
    @State var ragHits: [RagSearchHit] = []
    @State var ragSearchedOnce = false

    // Agent Network state
    @State var networkAgents: [SpecialistAgentInfo] = []
    @State var loadingNetwork = false
    @State var networkTaskInput = ""
    @State var runningNetwork = false
    @State var networkResult: AgentNetworkRunResult?
    @State var showNetworkTrace = false

    // Observability (Evals + OTel) state
    @State var evalsSummary: EvalSummary?
    @State var telemetrySummary: TelemetrySummary?
    @State var telemetrySpans: [TelemetrySpanRecord] = []
    @State var loadingObservability = false

    // Logs state
    @State var logsCatalog: LogsCatalog?
    @State var logsActiveStream: String?
    @State var logsLineCount: Int = 500
    @State var logsTail: LogTailResponse?
    @State var logsAutoRefresh = true
    @State var loadingLogs = false

    @State var panelError: String?

    public var body: some View {
        VStack(spacing: 0) {
            headerBar
            Divider().overlay(palette.border)

            HStack(spacing: 0) {
                sectionNav

                Rectangle()
                    .fill(palette.border)
                    .frame(width: 1)

                // Panel Content
                VStack(spacing: 0) {
                    if let error = panelError {
                        errorBanner(error)
                    }

                    switch activeTab {
                    case .memory:
                        memoryView
                    case .workflows:
                        workflowsView
                    case .rag:
                        ragView
                    case .network:
                        networkView
                    case .mcp:
                        mcpView
                    case .observability:
                        observabilityView
                    case .logs:
                        logsView
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .background(palette.sidebar)
        .task(id: activeTab) {
            panelError = nil
            switch activeTab {
            case .memory:
                await loadWorkingMemory()
            case .workflows:
                await loadWorkflows()
            case .rag:
                await loadRagDocuments()
            case .network:
                await loadNetworkAgents()
            case .mcp:
                await store.refreshAll()
            case .observability:
                await loadObservability()
            case .logs:
                await loadLogs()
            }
        }
    }
    // MARK: - Header

    private var headerBar: some View {
        HStack(spacing: 8) {
            Text("设置")
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(palette.ink)
            Spacer()
            Button(action: onClose) {
                Image(systemName: "xmark")
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(palette.inkDim)
                    .frame(width: 26, height: 26)
                    .background(palette.surfaceHover.opacity(0.6), in: RoundedRectangle(cornerRadius: 7))
            }
            .buttonStyle(.wideHitPlain)
            .help("关闭设置 (Esc)")
        }
        .padding(.horizontal, 12)
        .frame(height: 50)
    }

    // MARK: - Left Section Nav (mirrors the Web dialog's SECTIONS rail)

    private var sectionNav: some View {
        ScrollView(.vertical, showsIndicators: false) {
            VStack(alignment: .leading, spacing: 2) {
                ForEach(SettingsSection.allCases) { section in
                    let selected = activeTab == section
                    Button {
                        withAnimation(.easeInOut(duration: 0.14)) { activeTab = section }
                    } label: {
                        VStack(alignment: .leading, spacing: 2) {
                            HStack(spacing: 5) {
                                Image(systemName: section.iconName)
                                    .font(.system(size: 10.5))
                                Text(section.rawValue)
                                    .font(.system(size: 12, weight: selected ? .semibold : .medium))
                            }
                            .foregroundStyle(selected ? palette.ink : palette.inkMuted)
                            Text(section.hint)
                                .font(.system(size: 10))
                                .foregroundStyle(palette.inkDim)
                                .lineLimit(1)
                        }
                        .padding(.horizontal, 9)
                        .padding(.vertical, 7)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(selected ? palette.surface : Color.clear, in: RoundedRectangle(cornerRadius: 9))
                    }
                    .buttonStyle(.wideHitPlain)
                }
            }
            .padding(8)
        }
        .frame(width: 176)
        .background(palette.canvas.opacity(0.5))
    }

    // MARK: - Error banner (shared across sections)

    @ViewBuilder
    private func errorBanner(_ error: String) -> some View {
        HStack(spacing: 6) {
            Image(systemName: "exclamationmark.triangle.fill")
                .font(.system(size: 11))
                .foregroundStyle(palette.crimson)
            Text(error)
                .font(.system(size: 11.5))
                .foregroundStyle(palette.crimson)
                .lineLimit(3)
            Spacer()
            Button { panelError = nil } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 10))
                    .foregroundStyle(palette.inkDim)
                    .frame(width: 20, height: 20)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.wideHitPlain)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(palette.crimson.opacity(0.1))
    }
}
