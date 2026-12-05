import AgentCoreKit
import AppKit
import SwiftUI

public enum MastraInspectorTab: String, CaseIterable, Identifiable {
    case memory = "记忆"
    case workflows = "工作流"
    case rag = "知识库"
    case network = "协作"
    case observability = "观测"

    public var id: String { rawValue }

    public var iconName: String {
        switch self {
        case .memory: return "brain.head.profile"
        case .workflows: return "arrow.triangle.branch"
        case .rag: return "books.vertical"
        case .network: return "point.3.connected.trianglepath.dotted"
        case .observability: return "waveform.path.ecg"
        }
    }
}

/// Native macOS right-side drawer exposing Mastra Working Memory / pgvector Semantic Recall,
/// Mastra vNext Workflows (with suspend/resume approval), and @mastra/rag Local Knowledge Base.
public struct MastraInspectorPanel: View {
    @Bindable var store: OmniSessionStore
    @Binding var activeTab: MastraInspectorTab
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

    @State var panelError: String?

    public var body: some View {
        VStack(spacing: 0) {
            headerBar
            Divider().overlay(palette.border)

            if let error = panelError {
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

            switch activeTab {
            case .memory:
                memoryView
            case .workflows:
                workflowsView
            case .rag:
                ragView
            case .network:
                networkView
            case .observability:
                observabilityView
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
            case .observability:
                await loadObservability()
            }
        }
    }
    // MARK: - Header

    private var headerBar: some View {
        HStack(spacing: 6) {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 2) {
                    ForEach(MastraInspectorTab.allCases) { tab in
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
            }
            .background(palette.canvas, in: RoundedRectangle(cornerRadius: 9))
            .overlay(RoundedRectangle(cornerRadius: 9).strokeBorder(palette.border, lineWidth: 1))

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
}
