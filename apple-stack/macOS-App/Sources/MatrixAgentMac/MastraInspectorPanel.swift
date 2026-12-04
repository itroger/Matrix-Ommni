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
    @State private var workingMemory = ""
    @State private var loadingMemory = false
    @State private var savingMemory = false
    @State private var memoryBanner: String?
    @State private var memoryQuery = ""
    @State private var searchingMemory = false
    @State private var memoryHits: [MemorySearchHit] = []
    @State private var memorySearchedOnce = false

    // Workflows state
    @State private var workflows: [WorkflowSummary] = []
    @State private var loadingWorkflows = false
    @State private var runningWorkflowId: String?
    @State private var resumingWorkflow = false
    @State private var lastWorkflowRun: WorkflowRunResult?
    @State private var customNoteTitle = ""

    // RAG state
    @State private var ragStats = RagStats()
    @State private var ragDocuments: [RagDocumentSummary] = []
    @State private var loadingRag = false
    @State private var ragPathInput = ""
    @State private var ingestingRag = false
    @State private var ragBanner: String?
    @State private var showTextIngest = false
    @State private var ragNoteTitle = ""
    @State private var ragNoteContent = ""
    @State private var ragQuery = ""
    @State private var searchingRag = false
    @State private var ragHits: [RagSearchHit] = []
    @State private var ragSearchedOnce = false

    // Agent Network state
    @State private var networkAgents: [SpecialistAgentInfo] = []
    @State private var loadingNetwork = false
    @State private var networkTaskInput = ""
    @State private var runningNetwork = false
    @State private var networkResult: AgentNetworkRunResult?
    @State private var showNetworkTrace = false

    // Observability (Evals + OTel) state
    @State private var evalsSummary: EvalSummary?
    @State private var telemetrySummary: TelemetrySummary?
    @State private var telemetrySpans: [TelemetrySpanRecord] = []
    @State private var loadingObservability = false

    @State private var panelError: String?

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

    // MARK: - 1. Memory Tab

    private var memoryView: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                // Working Memory Editor
                VStack(alignment: .leading, spacing: 8) {
                    HStack {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Working Memory（用户画像）")
                                .font(.system(size: 12.5, weight: .semibold))
                                .foregroundStyle(palette.ink)
                            Text("跨会话自动注入 Mastra Chat 上下文")
                                .font(.system(size: 11))
                                .foregroundStyle(palette.inkDim)
                        }
                        Spacer()
                        if let banner = memoryBanner {
                            Text(banner)
                                .font(.system(size: 10.5, design: .monospaced))
                                .foregroundStyle(palette.sage)
                        }
                        Button {
                            Task { await loadWorkingMemory() }
                        } label: {
                            Image(systemName: "arrow.clockwise")
                                .font(.system(size: 11.5))
                                .foregroundStyle(palette.inkMuted)
                                .frame(width: 24, height: 24)
                        }
                        .buttonStyle(.wideHitPlain)
                        .help("重新加载")

                        Button {
                            Task { await saveWorkingMemory() }
                        } label: {
                            Text(savingMemory ? "保存中..." : "保存")
                                .font(.system(size: 11.5, weight: .medium))
                                .foregroundStyle(.white)
                                .padding(.horizontal, 10)
                                .padding(.vertical, 5)
                                .background(palette.terracotta, in: RoundedRectangle(cornerRadius: 7))
                        }
                        .buttonStyle(.wideHitPlain)
                        .disabled(savingMemory || loadingMemory)
                    }

                    TextEditor(text: $workingMemory)
                        .font(.system(size: 12, design: .monospaced))
                        .foregroundStyle(palette.ink)
                        .scrollContentBackground(.hidden)
                        .padding(8)
                        .frame(minHeight: 140, maxHeight: 200)
                        .background(palette.canvas, in: RoundedRectangle(cornerRadius: 9))
                        .overlay(RoundedRectangle(cornerRadius: 9).strokeBorder(palette.border, lineWidth: 1))
                }
                .padding(12)
                .background(palette.surface, in: RoundedRectangle(cornerRadius: 12))
                .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(palette.border, lineWidth: 1))

                // Semantic Recall Search
                VStack(alignment: .leading, spacing: 8) {
                    Text("pgvector 长期记忆语义检索")
                        .font(.system(size: 12.5, weight: .semibold))
                        .foregroundStyle(palette.ink)
                    Text("1536 维余弦相似度跨会话召回历史事实与决策")
                        .font(.system(size: 11))
                        .foregroundStyle(palette.inkDim)

                    HStack(spacing: 6) {
                        TextField("输入关键词或自然语言查询...", text: $memoryQuery)
                            .textFieldStyle(.plain)
                            .font(.system(size: 12))
                            .padding(.horizontal, 9)
                            .padding(.vertical, 6)
                            .background(palette.canvas, in: RoundedRectangle(cornerRadius: 8))
                            .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(palette.border, lineWidth: 1))
                            .onSubmit { Task { await searchMemories() } }

                        Button {
                            Task { await searchMemories() }
                        } label: {
                            Text(searchingMemory ? "检索中" : "检索")
                                .font(.system(size: 11.5, weight: .medium))
                                .foregroundStyle(palette.ink)
                                .padding(.horizontal, 10)
                                .padding(.vertical, 6)
                                .background(palette.canvas, in: RoundedRectangle(cornerRadius: 8))
                                .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(palette.borderStrong, lineWidth: 1))
                        }
                        .buttonStyle(.wideHitPlain)
                        .disabled(searchingMemory || memoryQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }

                    if !memoryHits.isEmpty {
                        VStack(spacing: 8) {
                            ForEach(memoryHits) { hit in
                                VStack(alignment: .leading, spacing: 4) {
                                    HStack {
                                        Text(hit.kind)
                                            .font(.system(size: 10, weight: .medium, design: .monospaced))
                                            .foregroundStyle(palette.inkMuted)
                                            .padding(.horizontal, 6)
                                            .padding(.vertical, 2)
                                            .background(palette.surfaceHover, in: Capsule())
                                        Text(hit.sourceMode)
                                            .font(.system(size: 10, design: .monospaced))
                                            .foregroundStyle(palette.inkDim)
                                        Spacer()
                                        if let sim = hit.similarity {
                                            Text(String(format: "%.1f%%", sim * 100))
                                                .font(.system(size: 10.5, design: .monospaced))
                                                .foregroundStyle(palette.amber)
                                        }
                                    }
                                    Text(hit.content)
                                        .font(.system(size: 12))
                                        .foregroundStyle(palette.ink)
                                        .textSelection(.enabled)
                                }
                                .padding(9)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .background(palette.canvas, in: RoundedRectangle(cornerRadius: 8))
                                .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(palette.border, lineWidth: 1))
                            }
                        }
                    } else if memorySearchedOnce && !searchingMemory {
                        Text("未匹配到相关长期记忆")
                            .font(.system(size: 11.5))
                            .foregroundStyle(palette.inkDim)
                            .frame(maxWidth: .infinity, alignment: .center)
                            .padding(.vertical, 10)
                    }
                }
                .padding(12)
                .background(palette.surface, in: RoundedRectangle(cornerRadius: 12))
                .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(palette.border, lineWidth: 1))
            }
            .padding(12)
        }
    }

    // MARK: - 2. Workflows Tab

    private var workflowsView: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                if loadingWorkflows && workflows.isEmpty {
                    ProgressView("加载 Mastra 工作流...")
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 24)
                } else {
                    ForEach(workflows) { wf in
                        VStack(alignment: .leading, spacing: 6) {
                            HStack(alignment: .top) {
                                VStack(alignment: .leading, spacing: 4) {
                                    HStack(spacing: 6) {
                                        Text(wf.name)
                                            .font(.system(size: 12.5, weight: .semibold))
                                            .foregroundStyle(palette.ink)
                                        if wf.supportsSuspendResume {
                                            Text("审批挂起")
                                                .font(.system(size: 10, weight: .medium))
                                                .foregroundStyle(palette.amber)
                                                .padding(.horizontal, 6)
                                                .padding(.vertical, 2)
                                                .background(palette.amber.opacity(0.14), in: Capsule())
                                        }
                                    }
                                    Text(wf.description)
                                        .font(.system(size: 11.5))
                                        .foregroundStyle(palette.inkDim)
                                }
                                Spacer(minLength: 8)
                                Button {
                                    Task { await runWorkflow(wf) }
                                } label: {
                                    Text(runningWorkflowId == wf.id ? "运行中..." : "运行")
                                        .font(.system(size: 11.5, weight: .medium))
                                        .foregroundStyle(.white)
                                        .padding(.horizontal, 10)
                                        .padding(.vertical, 5)
                                        .background(palette.terracotta, in: RoundedRectangle(cornerRadius: 7))
                                }
                                .buttonStyle(.wideHitPlain)
                                .disabled(runningWorkflowId != nil || resumingWorkflow)
                            }
                        }
                        .padding(12)
                        .background(palette.surface, in: RoundedRectangle(cornerRadius: 12))
                        .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(palette.border, lineWidth: 1))
                    }
                }

                if let run = lastWorkflowRun {
                    workflowResultCard(run)
                }
            }
            .padding(12)
        }
    }

    @ViewBuilder
    private func workflowResultCard(_ run: WorkflowRunResult) -> some View {
        let isSuspended = run.status == "suspended"
        let isFailed = run.status == "failed"
        let previewText = run.suspendPayload?.briefingPreview
            ?? run.result?.briefingMarkdown
            ?? run.result?.reportMarkdown

        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text(run.workflowId)
                    .font(.system(size: 12, weight: .semibold, design: .monospaced))
                    .foregroundStyle(palette.ink)
                Text(isSuspended ? "等待人工确认" : (isFailed ? "执行失败" : "已完成"))
                    .font(.system(size: 10.5, weight: .medium))
                    .foregroundStyle(isSuspended ? palette.amber : (isFailed ? palette.crimson : palette.sage))
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2)
                    .background(
                        (isSuspended ? palette.amber : (isFailed ? palette.crimson : palette.sage)).opacity(0.14),
                        in: Capsule()
                    )
                Spacer()
                Text(String(run.runId.prefix(8)))
                    .font(.system(size: 10, design: .monospaced))
                    .foregroundStyle(palette.inkDim)
            }

            if isSuspended {
                VStack(alignment: .leading, spacing: 8) {
                    Text(run.suspendPayload?.message ?? "工作流已挂起，请确认是否继续执行下一步。")
                        .font(.system(size: 12))
                        .foregroundStyle(palette.ink)

                    TextField("Apple Notes 标题", text: $customNoteTitle)
                        .textFieldStyle(.plain)
                        .font(.system(size: 12))
                        .padding(.horizontal, 9)
                        .padding(.vertical, 6)
                        .background(palette.surface, in: RoundedRectangle(cornerRadius: 7))
                        .overlay(RoundedRectangle(cornerRadius: 7).strokeBorder(palette.border, lineWidth: 1))

                    HStack(spacing: 8) {
                        Button {
                            Task { await resumeWorkflow(approved: true) }
                        } label: {
                            Text(resumingWorkflow ? "恢复中..." : "确认写入 Apple Notes")
                                .font(.system(size: 11.5, weight: .medium))
                                .foregroundStyle(.white)
                                .padding(.horizontal, 10)
                                .padding(.vertical, 6)
                                .background(palette.terracotta, in: RoundedRectangle(cornerRadius: 7))
                        }
                        .buttonStyle(.wideHitPlain)
                        .disabled(resumingWorkflow)

                        Button {
                            Task { await resumeWorkflow(approved: false) }
                        } label: {
                            Text("仅保留预览")
                                .font(.system(size: 11.5, weight: .medium))
                                .foregroundStyle(palette.ink)
                                .padding(.horizontal, 10)
                                .padding(.vertical, 6)
                                .background(palette.surface, in: RoundedRectangle(cornerRadius: 7))
                                .overlay(RoundedRectangle(cornerRadius: 7).strokeBorder(palette.borderStrong, lineWidth: 1))
                        }
                        .buttonStyle(.wideHitPlain)
                        .disabled(resumingWorkflow)
                    }
                }
                .padding(10)
                .background(palette.canvas, in: RoundedRectangle(cornerRadius: 9))
                .overlay(RoundedRectangle(cornerRadius: 9).strokeBorder(palette.amber.opacity(0.45), lineWidth: 1))
            }

            if let output = run.result, run.status == "success" {
                HStack(spacing: 8) {
                    if let savedNotes = output.savedToNotes {
                        Text("Apple Notes: \(savedNotes ? "已写入" : "未写入")")
                            .font(.system(size: 10.5))
                            .foregroundStyle(savedNotes ? palette.sage : palette.inkDim)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 2)
                            .background(palette.canvas, in: Capsule())
                    }
                    if let savedMem = output.savedToMemory {
                        Text("长期记忆: \(savedMem ? "已归档" : "未归档")")
                            .font(.system(size: 10.5))
                            .foregroundStyle(savedMem ? palette.sage : palette.inkDim)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 2)
                            .background(palette.canvas, in: Capsule())
                    }
                }
            }

            if let err = run.error {
                Text(err)
                    .font(.system(size: 11.5))
                    .foregroundStyle(palette.crimson)
            }

            if let preview = previewText, !preview.isEmpty {
                ScrollView {
                    Text(preview)
                        .font(.system(size: 12))
                        .foregroundStyle(palette.ink)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .textSelection(.enabled)
                        .padding(10)
                }
                .frame(maxHeight: 280)
                .background(palette.canvas, in: RoundedRectangle(cornerRadius: 9))
                .overlay(RoundedRectangle(cornerRadius: 9).strokeBorder(palette.border, lineWidth: 1))
            }
        }
        .padding(12)
        .background(isSuspended ? palette.amber.opacity(0.06) : palette.surface, in: RoundedRectangle(cornerRadius: 12))
        .overlay(
            RoundedRectangle(cornerRadius: 12)
                .strokeBorder(isSuspended ? palette.amber.opacity(0.5) : palette.border, lineWidth: 1)
        )
    }

    // MARK: - 3. RAG Knowledge Base Tab

    private var ragView: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                // Ingest Card
                VStack(alignment: .leading, spacing: 8) {
                    HStack {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("本地知识库（@mastra/rag）")
                                .font(.system(size: 12.5, weight: .semibold))
                                .foregroundStyle(palette.ink)
                            Text("\(ragStats.documentCount) 篇文档 · \(ragStats.chunkCount) 个 pgvector 切片")
                                .font(.system(size: 11, design: .monospaced))
                                .foregroundStyle(palette.inkDim)
                        }
                        Spacer()
                        Button {
                            withAnimation(.easeInOut(duration: 0.14)) { showTextIngest.toggle() }
                        } label: {
                            Text(showTextIngest ? "收起" : "+ 文本")
                                .font(.system(size: 11, weight: .medium))
                                .foregroundStyle(palette.inkMuted)
                        }
                        .buttonStyle(.wideHitPlain)

                        Button {
                            Task { await loadRagDocuments() }
                        } label: {
                            Image(systemName: "arrow.clockwise")
                                .font(.system(size: 11.5))
                                .foregroundStyle(palette.inkMuted)
                                .frame(width: 24, height: 24)
                        }
                        .buttonStyle(.wideHitPlain)
                    }

                    HStack(spacing: 6) {
                        TextField("输入本地文件或目录路径...", text: $ragPathInput)
                            .textFieldStyle(.plain)
                            .font(.system(size: 11.5, design: .monospaced))
                            .padding(.horizontal, 8)
                            .padding(.vertical, 6)
                            .background(palette.canvas, in: RoundedRectangle(cornerRadius: 8))
                            .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(palette.border, lineWidth: 1))
                            .onSubmit { Task { await ingestRagPath() } }

                        Button {
                            pickLocalPathWithOpenPanel()
                        } label: {
                            Image(systemName: "folder")
                                .font(.system(size: 12))
                                .foregroundStyle(palette.inkMuted)
                                .frame(width: 28, height: 28)
                                .background(palette.canvas, in: RoundedRectangle(cornerRadius: 8))
                                .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(palette.borderStrong, lineWidth: 1))
                        }
                        .buttonStyle(.wideHitPlain)
                        .help("选择本地文件或目录")

                        Button {
                            Task { await ingestRagPath() }
                        } label: {
                            Text(ingestingRag ? "索引中" : "入库")
                                .font(.system(size: 11.5, weight: .medium))
                                .foregroundStyle(.white)
                                .padding(.horizontal, 10)
                                .padding(.vertical, 6)
                                .background(palette.terracotta, in: RoundedRectangle(cornerRadius: 8))
                        }
                        .buttonStyle(.wideHitPlain)
                        .disabled(ingestingRag || ragPathInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }

                    if showTextIngest {
                        VStack(alignment: .leading, spacing: 6) {
                            TextField("文档标题（如：项目约定）", text: $ragNoteTitle)
                                .textFieldStyle(.plain)
                                .font(.system(size: 12))
                                .padding(.horizontal, 8)
                                .padding(.vertical, 5)
                                .background(palette.surface, in: RoundedRectangle(cornerRadius: 7))
                                .overlay(RoundedRectangle(cornerRadius: 7).strokeBorder(palette.border, lineWidth: 1))

                            TextEditor(text: $ragNoteContent)
                                .font(.system(size: 11.5, design: .monospaced))
                                .scrollContentBackground(.hidden)
                                .padding(6)
                                .frame(height: 88)
                                .background(palette.surface, in: RoundedRectangle(cornerRadius: 7))
                                .overlay(RoundedRectangle(cornerRadius: 7).strokeBorder(palette.border, lineWidth: 1))

                            HStack {
                                Spacer()
                                Button {
                                    Task { await ingestRagText() }
                                } label: {
                                    Text(ingestingRag ? "入库中..." : "切分并入库")
                                        .font(.system(size: 11.5, weight: .medium))
                                        .foregroundStyle(.white)
                                        .padding(.horizontal, 10)
                                        .padding(.vertical, 5)
                                        .background(palette.terracotta, in: RoundedRectangle(cornerRadius: 7))
                                }
                                .buttonStyle(.wideHitPlain)
                                .disabled(ingestingRag || ragNoteContent.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                            }
                        }
                        .padding(8)
                        .background(palette.canvas, in: RoundedRectangle(cornerRadius: 9))
                        .overlay(RoundedRectangle(cornerRadius: 9).strokeBorder(palette.border, lineWidth: 1))
                    }

                    if let banner = ragBanner {
                        Text(banner)
                            .font(.system(size: 11))
                            .foregroundStyle(palette.sage)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 5)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(palette.sage.opacity(0.1), in: RoundedRectangle(cornerRadius: 7))
                    }
                }
                .padding(12)
                .background(palette.surface, in: RoundedRectangle(cornerRadius: 12))
                .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(palette.border, lineWidth: 1))

                // Hybrid Search
                VStack(alignment: .leading, spacing: 8) {
                    Text("混合语义检索")
                        .font(.system(size: 12.5, weight: .semibold))
                        .foregroundStyle(palette.ink)

                    HStack(spacing: 6) {
                        TextField("检索知识库文档片段...", text: $ragQuery)
                            .textFieldStyle(.plain)
                            .font(.system(size: 12))
                            .padding(.horizontal, 9)
                            .padding(.vertical, 6)
                            .background(palette.canvas, in: RoundedRectangle(cornerRadius: 8))
                            .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(palette.border, lineWidth: 1))
                            .onSubmit { Task { await searchRag() } }

                        Button {
                            Task { await searchRag() }
                        } label: {
                            Text(searchingRag ? "检索中" : "检索")
                                .font(.system(size: 11.5, weight: .medium))
                                .foregroundStyle(palette.ink)
                                .padding(.horizontal, 10)
                                .padding(.vertical, 6)
                                .background(palette.canvas, in: RoundedRectangle(cornerRadius: 8))
                                .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(palette.borderStrong, lineWidth: 1))
                        }
                        .buttonStyle(.wideHitPlain)
                        .disabled(searchingRag || ragQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }

                    if !ragHits.isEmpty {
                        VStack(spacing: 8) {
                            ForEach(ragHits) { hit in
                                VStack(alignment: .leading, spacing: 4) {
                                    HStack {
                                        Text("\(hit.title) #\(hit.chunkIndex)")
                                            .font(.system(size: 11, weight: .medium, design: .monospaced))
                                            .foregroundStyle(palette.ink)
                                            .lineLimit(1)
                                        Spacer()
                                        Text(String(format: "%.1f%%", hit.similarity * 100))
                                            .font(.system(size: 10.5, design: .monospaced))
                                            .foregroundStyle(palette.amber)
                                    }
                                    Text(hit.content)
                                        .font(.system(size: 11.5))
                                        .foregroundStyle(palette.inkMuted)
                                        .lineLimit(4)
                                        .textSelection(.enabled)
                                }
                                .padding(9)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .background(palette.canvas, in: RoundedRectangle(cornerRadius: 8))
                                .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(palette.border, lineWidth: 1))
                            }
                        }
                    } else if ragSearchedOnce && !searchingRag {
                        Text("未检索到相关文档片段")
                            .font(.system(size: 11.5))
                            .foregroundStyle(palette.inkDim)
                            .frame(maxWidth: .infinity, alignment: .center)
                            .padding(.vertical, 8)
                    }
                }
                .padding(12)
                .background(palette.surface, in: RoundedRectangle(cornerRadius: 12))
                .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(palette.border, lineWidth: 1))

                // Indexed Documents List
                VStack(alignment: .leading, spacing: 8) {
                    Text("已索引文档 (\(ragDocuments.count))")
                        .font(.system(size: 12.5, weight: .semibold))
                        .foregroundStyle(palette.ink)

                    if loadingRag && ragDocuments.isEmpty {
                        ProgressView()
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 12)
                    } else if ragDocuments.isEmpty {
                        Text("知识库为空，可在上方选择目录或录入文本")
                            .font(.system(size: 11.5))
                            .foregroundStyle(palette.inkDim)
                            .frame(maxWidth: .infinity, alignment: .center)
                            .padding(.vertical, 10)
                    } else {
                        VStack(spacing: 6) {
                            ForEach(ragDocuments) { doc in
                                HStack(spacing: 8) {
                                    VStack(alignment: .leading, spacing: 2) {
                                        HStack(spacing: 6) {
                                            Text(doc.title)
                                                .font(.system(size: 12, weight: .medium))
                                                .foregroundStyle(palette.ink)
                                                .lineLimit(1)
                                            Text("\(doc.chunkCount) 切片")
                                                .font(.system(size: 10, design: .monospaced))
                                                .foregroundStyle(palette.inkMuted)
                                                .padding(.horizontal, 5)
                                                .padding(.vertical, 1)
                                                .background(palette.surfaceHover, in: Capsule())
                                        }
                                        Text(doc.source)
                                            .font(.system(size: 10, design: .monospaced))
                                            .foregroundStyle(palette.inkDim)
                                            .lineLimit(1)
                                            .truncationMode(.middle)
                                    }
                                    Spacer()
                                    Button {
                                        Task { await deleteRagDocument(doc.id) }
                                    } label: {
                                        Image(systemName: "trash")
                                            .font(.system(size: 11.5))
                                            .foregroundStyle(palette.inkDim)
                                    }
                                    .buttonStyle(.wideHitPlain)
                                    .help("从知识库移除")
                                }
                                .padding(8)
                                .background(palette.canvas, in: RoundedRectangle(cornerRadius: 8))
                                .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(palette.border, lineWidth: 1))
                            }
                        }
                    }
                }
                .padding(12)
                .background(palette.surface, in: RoundedRectangle(cornerRadius: 12))
                .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(palette.border, lineWidth: 1))
            }
            .padding(12)
        }
    }

    // MARK: - Actions

    private func loadWorkingMemory() async {
        loadingMemory = true
        defer { loadingMemory = false }
        do {
            workingMemory = try await store.client.getWorkingMemory()
        } catch {
            panelError = "加载 Working Memory 失败：\(error.localizedDescription)"
        }
    }

    private func saveWorkingMemory() async {
        savingMemory = true
        memoryBanner = nil
        panelError = nil
        defer { savingMemory = false }
        do {
            try await store.client.updateWorkingMemory(workingMemory)
            memoryBanner = "已同步"
        } catch {
            panelError = "保存失败：\(error.localizedDescription)"
        }
    }

    private func searchMemories() async {
        let q = memoryQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !q.isEmpty else { return }
        searchingMemory = true
        panelError = nil
        defer { searchingMemory = false }
        do {
            memoryHits = try await store.client.searchMemories(query: q, limit: 8)
            memorySearchedOnce = true
        } catch {
            panelError = "语义检索失败：\(error.localizedDescription)"
        }
    }

    private func loadWorkflows() async {
        loadingWorkflows = true
        defer { loadingWorkflows = false }
        do {
            workflows = try await store.client.listWorkflows()
        } catch {
            panelError = "加载工作流失败：\(error.localizedDescription)"
        }
    }

    private func runWorkflow(_ wf: WorkflowSummary) async {
        runningWorkflowId = wf.id
        panelError = nil
        defer { runningWorkflowId = nil }
        do {
            let res = try await store.client.runWorkflow(
                id: wf.id,
                modelTier: store.currentModelTier,
                autoSave: wf.id == "daily-briefing" ? false : nil,
                workspacePath: wf.id == "workspace-audit" && !store.workspacePath.isEmpty ? store.workspacePath : nil
            )
            lastWorkflowRun = res
            if let suggested = res.suspendPayload?.suggestedTitle {
                customNoteTitle = suggested
            }
        } catch {
            panelError = "执行工作流失败：\(error.localizedDescription)"
        }
    }

    private func resumeWorkflow(approved: Bool) async {
        guard let run = lastWorkflowRun else { return }
        resumingWorkflow = true
        panelError = nil
        defer { resumingWorkflow = false }
        let stepId = run.suspendedSteps?.first?.first ?? "save-to-notes"
        let title = customNoteTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        do {
            lastWorkflowRun = try await store.client.resumeWorkflow(
                id: run.workflowId,
                runId: run.runId,
                stepId: stepId,
                approved: approved,
                customTitle: title.isEmpty ? nil : title
            )
        } catch {
            panelError = "恢复工作流失败：\(error.localizedDescription)"
        }
    }

    private func loadRagDocuments() async {
        loadingRag = true
        defer { loadingRag = false }
        do {
            let data = try await store.client.listRagDocuments(limit: 100)
            ragStats = data.stats
            ragDocuments = data.documents
        } catch {
            panelError = "加载知识库失败：\(error.localizedDescription)"
        }
    }

    private func pickLocalPathWithOpenPanel() {
        let panel = NSOpenPanel()
        panel.canChooseFiles = true
        panel.canChooseDirectories = true
        panel.allowsMultipleSelection = false
        panel.prompt = "选择入库"
        panel.message = "选择要导入到 Matrix RAG 知识库的本地文件或目录"
        if panel.runModal() == .OK, let url = panel.url {
            ragPathInput = url.path
        }
    }

    private func ingestRagPath() async {
        let path = ragPathInput.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !path.isEmpty else { return }
        ingestingRag = true
        ragBanner = nil
        panelError = nil
        defer { ingestingRag = false }
        do {
            let res = try await store.client.ingestRagPath(path: path)
            ragBanner = "入库完成：新增/更新 \(res.indexedCount) 篇，跳过 \(res.skippedCount) 篇，共 \(res.totalChunks) 切片"
            await loadRagDocuments()
        } catch {
            panelError = "导入路径失败：\(error.localizedDescription)"
        }
    }

    private func ingestRagText() async {
        let content = ragNoteContent.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !content.isEmpty else { return }
        ingestingRag = true
        ragBanner = nil
        panelError = nil
        defer { ingestingRag = false }
        let title = ragNoteTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        do {
            let res = try await store.client.ingestRagText(
                title: title.isEmpty ? "快速笔记" : title,
                content: content
            )
            ragBanner = res.skipped
                ? "内容未变化，已跳过（\(res.chunkCount) 切片）"
                : "已入库「\(res.document.title)」（\(res.chunkCount) 切片）"
            ragNoteTitle = ""
            ragNoteContent = ""
            showTextIngest = false
            await loadRagDocuments()
        } catch {
            panelError = "文本入库失败：\(error.localizedDescription)"
        }
    }

    private func searchRag() async {
        let q = ragQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !q.isEmpty else { return }
        searchingRag = true
        panelError = nil
        defer { searchingRag = false }
        do {
            ragHits = try await store.client.queryRag(query: q, topK: 5)
            ragSearchedOnce = true
        } catch {
            panelError = "知识库检索失败：\(error.localizedDescription)"
        }
    }

    private func deleteRagDocument(_ id: String) async {
        panelError = nil
        do {
            try await store.client.deleteRagDocument(id: id)
            await loadRagDocuments()
        } catch {
            panelError = "删除文档失败：\(error.localizedDescription)"
        }
    }

    // MARK: - 4. Agent Network Tab

    private var networkView: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                VStack(alignment: .leading, spacing: 8) {
                    HStack {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Mastra Agent Network")
                                .font(.system(size: 12.5, weight: .semibold))
                                .foregroundStyle(palette.ink)
                            Text("路由协调器自动委派多位专家协作完成任务")
                                .font(.system(size: 11))
                                .foregroundStyle(palette.inkDim)
                        }
                        Spacer()
                        Text("\(networkAgents.count) 专家")
                            .font(.system(size: 10.5, weight: .medium))
                            .foregroundStyle(palette.terracotta)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 2)
                            .background(palette.terracotta.opacity(0.14), in: Capsule())
                    }

                    if loadingNetwork && networkAgents.isEmpty {
                        ProgressView().frame(maxWidth: .infinity).padding(.vertical, 10)
                    } else {
                        ForEach(networkAgents) { ag in
                            VStack(alignment: .leading, spacing: 3) {
                                HStack {
                                    Text(ag.name)
                                        .font(.system(size: 11.5, weight: .semibold, design: .monospaced))
                                        .foregroundStyle(palette.ink)
                                    Spacer()
                                    Text(ag.role)
                                        .font(.system(size: 10.5))
                                        .foregroundStyle(palette.inkDim)
                                }
                                Text(ag.capabilities.joined(separator: " · "))
                                    .font(.system(size: 11))
                                    .foregroundStyle(palette.inkMuted)
                            }
                            .padding(8)
                            .background(palette.canvas, in: RoundedRectangle(cornerRadius: 8))
                            .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(palette.border, lineWidth: 1))
                        }
                    }
                }
                .padding(12)
                .background(palette.surface, in: RoundedRectangle(cornerRadius: 12))
                .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(palette.border, lineWidth: 1))

                // Task Runner
                VStack(alignment: .leading, spacing: 8) {
                    Text("发起多智能体协作任务")
                        .font(.system(size: 12.5, weight: .semibold))
                        .foregroundStyle(palette.ink)

                    TextEditor(text: $networkTaskInput)
                        .font(.system(size: 12))
                        .foregroundStyle(palette.ink)
                        .scrollContentBackground(.hidden)
                        .padding(8)
                        .frame(height: 76)
                        .background(palette.canvas, in: RoundedRectangle(cornerRadius: 9))
                        .overlay(RoundedRectangle(cornerRadius: 9).strokeBorder(palette.border, lineWidth: 1))

                    HStack {
                        Text("自动采集 OTel Trace 与 Evals 评分")
                            .font(.system(size: 10.5, design: .monospaced))
                            .foregroundStyle(palette.inkDim)
                        Spacer()
                        Button {
                            Task { await runNetworkTask() }
                        } label: {
                            Text(runningNetwork ? "协作中..." : "启动协作")
                                .font(.system(size: 11.5, weight: .medium))
                                .foregroundStyle(.white)
                                .padding(.horizontal, 11)
                                .padding(.vertical, 6)
                                .background(palette.terracotta, in: RoundedRectangle(cornerRadius: 7))
                        }
                        .buttonStyle(.wideHitPlain)
                        .disabled(runningNetwork || networkTaskInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }
                }
                .padding(12)
                .background(palette.surface, in: RoundedRectangle(cornerRadius: 12))
                .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(palette.border, lineWidth: 1))

                if let res = networkResult {
                    VStack(alignment: .leading, spacing: 8) {
                        HStack {
                            Text(String(format: "总评 %.0f分", res.evaluation.scores.overall * 100))
                                .font(.system(size: 10.5, weight: .semibold))
                                .foregroundStyle(palette.sage)
                                .padding(.horizontal, 7)
                                .padding(.vertical, 2)
                                .background(palette.sage.opacity(0.14), in: Capsule())
                            Text(String(format: "%.1fs · %@", Double(res.durationMs) / 1000.0, String(res.traceId.prefix(8))))
                                .font(.system(size: 10.5, design: .monospaced))
                                .foregroundStyle(palette.inkDim)
                            Spacer()
                            Button {
                                showNetworkTrace.toggle()
                            } label: {
                                Text(showNetworkTrace ? "收起轨迹" : "委派轨迹 (\(res.delegatedAgents.count))")
                                    .font(.system(size: 11))
                                    .foregroundStyle(palette.amber)
                            }
                            .buttonStyle(.wideHitPlain)
                        }

                        if !res.delegatedAgents.isEmpty {
                            HStack(spacing: 6) {
                                ForEach(res.delegatedAgents, id: \.self) { name in
                                    Text(name)
                                        .font(.system(size: 10, design: .monospaced))
                                        .foregroundStyle(palette.inkMuted)
                                        .padding(.horizontal, 6)
                                        .padding(.vertical, 2)
                                        .background(palette.canvas, in: Capsule())
                                }
                            }
                        }

                        if showNetworkTrace && !res.interactionSummary.isEmpty {
                            ScrollView {
                                Text(res.interactionSummary)
                                    .font(.system(size: 11, design: .monospaced))
                                    .foregroundStyle(palette.inkMuted)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .textSelection(.enabled)
                                    .padding(8)
                            }
                            .frame(maxHeight: 160)
                            .background(palette.canvas, in: RoundedRectangle(cornerRadius: 8))
                            .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(palette.border, lineWidth: 1))
                        }

                        ScrollView {
                            Text(res.finalAnswer)
                                .font(.system(size: 12))
                                .foregroundStyle(palette.ink)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .textSelection(.enabled)
                                .padding(10)
                        }
                        .frame(maxHeight: 280)
                        .background(palette.canvas, in: RoundedRectangle(cornerRadius: 9))
                        .overlay(RoundedRectangle(cornerRadius: 9).strokeBorder(palette.border, lineWidth: 1))
                    }
                    .padding(12)
                    .background(palette.surface, in: RoundedRectangle(cornerRadius: 12))
                    .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(palette.border, lineWidth: 1))
                }
            }
            .padding(12)
        }
    }

    // MARK: - 5. Observability Tab (Evals + OTel)

    private var observabilityView: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                // Evals Card
                VStack(alignment: .leading, spacing: 8) {
                    HStack {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Mastra Evals 质量评估")
                                .font(.system(size: 12.5, weight: .semibold))
                                .foregroundStyle(palette.ink)
                            Text("累计评估 \(evalsSummary?.totalRuns ?? 0) 次")
                                .font(.system(size: 11, design: .monospaced))
                                .foregroundStyle(palette.inkDim)
                        }
                        Spacer()
                        Button {
                            Task { await loadObservability() }
                        } label: {
                            Image(systemName: "arrow.clockwise")
                                .font(.system(size: 11.5))
                                .foregroundStyle(palette.inkMuted)
                                .frame(width: 24, height: 24)
                        }
                        .buttonStyle(.wideHitPlain)
                    }

                    if loadingObservability && evalsSummary == nil {
                        ProgressView().frame(maxWidth: .infinity).padding(.vertical, 10)
                    } else {
                        let avg = evalsSummary?.averages
                        HStack(spacing: 6) {
                            metricTile("综合", value: avg?.overall ?? 0)
                            metricTile("相关性", value: avg?.relevancy ?? 0)
                            metricTile("完整性", value: avg?.completeness ?? 0)
                            metricTile("安全性", value: avg?.safety ?? 0)
                        }

                        if let recent = evalsSummary?.recent, !recent.isEmpty {
                            VStack(spacing: 6) {
                                ForEach(recent.prefix(6)) { item in
                                    VStack(alignment: .leading, spacing: 3) {
                                        HStack {
                                            Text(item.source)
                                                .font(.system(size: 10, weight: .medium, design: .monospaced))
                                                .foregroundStyle(item.source == "network" ? palette.terracotta : palette.inkMuted)
                                                .padding(.horizontal, 6)
                                                .padding(.vertical, 1)
                                                .background(palette.surfaceHover, in: Capsule())
                                            Text(String(format: "综合 %.0f%%", item.scores.overall * 100))
                                                .font(.system(size: 10.5, design: .monospaced))
                                                .foregroundStyle(palette.sage)
                                            Spacer()
                                            Text(String(format: "相关 %.0f%% · 完整 %.0f%%", item.scores.relevancy * 100, item.scores.completeness * 100))
                                                .font(.system(size: 10, design: .monospaced))
                                                .foregroundStyle(palette.inkDim)
                                        }
                                        Text(item.inputPreview)
                                            .font(.system(size: 11.5))
                                            .foregroundStyle(palette.inkMuted)
                                            .lineLimit(1)
                                    }
                                    .padding(8)
                                    .background(palette.canvas, in: RoundedRectangle(cornerRadius: 8))
                                    .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(palette.border, lineWidth: 1))
                                }
                            }
                        }
                    }
                }
                .padding(12)
                .background(palette.surface, in: RoundedRectangle(cornerRadius: 12))
                .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(palette.border, lineWidth: 1))

                // OTel Telemetry Card
                VStack(alignment: .leading, spacing: 8) {
                    HStack {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("OpenTelemetry 链路追踪")
                                .font(.system(size: 12.5, weight: .semibold))
                                .foregroundStyle(palette.ink)
                            Text("\(telemetrySummary?.totalSpans ?? 0) Spans · 均耗 \(telemetrySummary?.avgDurationMs ?? 0)ms · 错误 \(telemetrySummary?.errorCount ?? 0)")
                                .font(.system(size: 10.5, design: .monospaced))
                                .foregroundStyle(palette.inkDim)
                        }
                        Spacer()
                        Text(telemetrySummary?.otlpEndpoint != nil ? "OTLP" : "Local OTel")
                            .font(.system(size: 10, weight: .medium, design: .monospaced))
                            .foregroundStyle(palette.sage)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 2)
                            .background(palette.sage.opacity(0.14), in: Capsule())
                    }

                    if telemetrySpans.isEmpty {
                        Text("暂无链路记录，发起对话或协作后自动采集")
                            .font(.system(size: 11.5))
                            .foregroundStyle(palette.inkDim)
                            .frame(maxWidth: .infinity, alignment: .center)
                            .padding(.vertical, 10)
                    } else {
                        VStack(spacing: 6) {
                            ForEach(telemetrySpans.prefix(12)) { span in
                                HStack {
                                    Circle()
                                        .fill(span.status == "ok" ? palette.sage : palette.crimson)
                                        .frame(width: 6, height: 6)
                                    VStack(alignment: .leading, spacing: 1) {
                                        Text(span.name)
                                            .font(.system(size: 11, weight: .medium, design: .monospaced))
                                            .foregroundStyle(palette.ink)
                                            .lineLimit(1)
                                        Text("trace \(String(span.traceId.prefix(12)))")
                                            .font(.system(size: 9.5, design: .monospaced))
                                            .foregroundStyle(palette.inkDim)
                                    }
                                    Spacer()
                                    Text("\(span.durationMs)ms")
                                        .font(.system(size: 11, design: .monospaced))
                                        .foregroundStyle(palette.amber)
                                }
                                .padding(.horizontal, 8)
                                .padding(.vertical, 6)
                                .background(palette.canvas, in: RoundedRectangle(cornerRadius: 8))
                                .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(palette.border, lineWidth: 1))
                            }
                        }
                    }
                }
                .padding(12)
                .background(palette.surface, in: RoundedRectangle(cornerRadius: 12))
                .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(palette.border, lineWidth: 1))
            }
            .padding(12)
        }
    }

    private func metricTile(_ label: String, value: Double) -> some View {
        VStack(spacing: 2) {
            Text(String(format: "%.0f%%", value * 100))
                .font(.system(size: 13.5, weight: .semibold, design: .monospaced))
                .foregroundStyle(palette.ink)
            Text(label)
                .font(.system(size: 10))
                .foregroundStyle(palette.inkDim)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 8)
        .background(palette.canvas, in: RoundedRectangle(cornerRadius: 8))
        .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(palette.border, lineWidth: 1))
    }

    private func loadNetworkAgents() async {
        loadingNetwork = true
        defer { loadingNetwork = false }
        do {
            networkAgents = try await store.client.listNetworkAgents()
        } catch {
            panelError = "加载专家 Agent 失败：\(error.localizedDescription)"
        }
    }

    private func runNetworkTask() async {
        let task = networkTaskInput.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !task.isEmpty else { return }
        runningNetwork = true
        panelError = nil
        defer { runningNetwork = false }
        do {
            networkResult = try await store.client.runNetworkTask(
                task: task,
                modelTier: store.currentModelTier
            )
        } catch {
            panelError = "多智能体协作失败：\(error.localizedDescription)"
        }
    }

    private func loadObservability() async {
        loadingObservability = true
        defer { loadingObservability = false }
        do {
            async let evalsReq = store.client.getEvalsSummary(limit: 20)
            async let tracesReq = store.client.getTelemetryTraces(limit: 30)
            evalsSummary = try await evalsReq
            let traces = try await tracesReq
            telemetrySummary = traces.summary
            telemetrySpans = traces.spans
        } catch {
            panelError = "加载观测数据失败：\(error.localizedDescription)"
        }
    }
}
