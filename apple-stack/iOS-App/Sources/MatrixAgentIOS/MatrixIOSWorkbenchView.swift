#if os(iOS)
import AgentCoreKit
import SwiftUI

public struct MatrixIOSWorkbenchView: View {
    @Bindable var store: OmniSessionStore
    let liveActivity: MatrixLiveActivityManager

    @State private var draft = ""
    @State private var speech = SpeechInputController()
    @State private var showHistory = false
    @State private var showSettings = false
    @State private var serverURLText = "http://127.0.0.1:3000"
    @State private var authTokenText = ""

    public var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                transcriptList
                Divider()
                inputBar
            }
            .navigationTitle(store.mode == .code ? "Matrix · Code" : "Matrix · Chat")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button {
                        showHistory = true
                    } label: {
                        Image(systemName: "sidebar.left")
                    }
                }
                ToolbarItem(placement: .principal) {
                    Picker("Mode", selection: Binding(
                        get: { store.mode },
                        set: { store.switchMode($0) }
                    )) {
                        Text("Chat").tag(InteractionMode.chat)
                        Text("Code").tag(InteractionMode.code)
                    }
                    .pickerStyle(.segmented)
                    .frame(width: 140)
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Menu {
                        ForEach([ModelTier.auto, .local, .cloudFast], id: \.self) { tier in
                            Button {
                                store.currentModelTier = tier
                            } label: {
                                Label(
                                    "\(tier.displayTitle(for: store.mode)) (\(tier.sourceBadge))",
                                    systemImage: store.currentModelTier == tier ? "checkmark" : "cpu"
                                )
                            }
                        }
                        Divider()
                        Button {
                            store.startNewSession()
                        } label: {
                            Label("新建对话", systemImage: "square.and.pencil")
                        }
                        Button {
                            showSettings = true
                        } label: {
                            Label("服务器设置", systemImage: "gear")
                        }
                    } label: {
                        Image(systemName: "ellipsis.circle")
                    }
                }
            }
            .sheet(isPresented: $showHistory) {
                historySheet
            }
            .sheet(isPresented: $showSettings) {
                settingsSheet
            }
            .sheet(item: Binding(
                get: { store.pendingApprovals.first },
                set: { _ in }
            )) { approval in
                approvalSheet(approval)
                    .presentationDetents([.medium])
            }
            .onChange(of: store.isRunning) { _, running in
                Task {
                    if running {
                        await liveActivity.startOrUpdate(
                            sessionTitle: store.activeSession?.title ?? "Matrix Agent",
                            statusLabel: "正在推理...",
                            mode: store.mode
                        )
                    } else {
                        await liveActivity.end()
                    }
                }
            }
        }
    }

    private var transcriptList: some View {
        ScrollView {
            if store.transcript.isEmpty {
                VStack(spacing: 10) {
                    Spacer(minLength: 100)
                    Text(store.mode == .code ? "准备好开始编码了吗？" : "今天想聊点什么？")
                        .font(.system(.title2, design: .serif))
                    Text("\(store.currentModelTier.displayTitle(for: store.mode)) · \(store.currentModelTier.sourceBadge)")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity)
            } else {
                LazyVStack(alignment: .leading, spacing: 14) {
                    ForEach(store.transcript) { entry in
                        if entry.role == .user {
                            HStack {
                                Spacer(minLength: 48)
                                Text(entry.content)
                                    .padding(.horizontal, 14)
                                    .padding(.vertical, 9)
                                    .background(Color.accentColor.opacity(0.15), in: RoundedRectangle(cornerRadius: 16))
                            }
                        } else {
                            VStack(alignment: .leading, spacing: 6) {
                                ForEach(entry.tools) { tool in
                                    Label(tool.toolName, systemImage: tool.status == .running ? "gearshape.2" : "checkmark.circle")
                                        .font(.caption.monospaced())
                                        .foregroundStyle(.secondary)
                                }
                                if !entry.content.isEmpty {
                                    Text(entry.content)
                                        .textSelection(.enabled)
                                        .font(.body)
                                }
                                if let err = entry.error {
                                    Text("✗ \(err)")
                                        .font(.caption.monospaced())
                                        .foregroundStyle(.red)
                                }
                            }
                        }
                    }
                }
                .padding(16)
            }
        }
    }

    private var inputBar: some View {
        HStack(spacing: 10) {
            Button {
                speech.toggleRecording { text in
                    draft = text
                }
            } label: {
                Image(systemName: speech.isRecording ? "waveform.circle.fill" : "mic.circle")
                    .font(.title2)
                    .foregroundStyle(speech.isRecording ? .red : .secondary)
            }

            TextField(
                store.mode == .code ? "输入编码任务..." : "有什么可以帮你的？",
                text: $draft,
                axis: .vertical
            )
            .lineLimit(1...4)
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .background(.quaternary.opacity(0.5), in: RoundedRectangle(cornerRadius: 18))

            if store.isRunning {
                Button {
                    Task { await store.abortGeneration() }
                } label: {
                    Image(systemName: "stop.circle.fill")
                        .font(.title2)
                        .foregroundStyle(.red)
                }
            } else {
                Button {
                    let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
                    guard !text.isEmpty else { return }
                    draft = ""
                    Task { await store.sendPrompt(text) }
                } label: {
                    Image(systemName: "arrow.up.circle.fill")
                        .font(.title2)
                }
                .disabled(draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
    }

    private var historySheet: some View {
        NavigationStack {
            List {
                ForEach(store.modeSessions) { session in
                    Button {
                        showHistory = false
                        Task { await store.selectSession(session.id) }
                    } label: {
                        VStack(alignment: .leading, spacing: 3) {
                            Text(session.title)
                                .font(.body)
                                .foregroundStyle(.primary)
                            Text(session.updatedAt)
                                .font(.caption2.monospaced())
                                .foregroundStyle(.secondary)
                        }
                    }
                }
                .onDelete { offsets in
                    for idx in offsets {
                        let id = store.modeSessions[idx].id
                        Task { await store.deleteSession(id) }
                    }
                }
            }
            .navigationTitle("\(store.mode.displayName) 历史记录")
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("完成") { showHistory = false }
                }
            }
        }
    }

    private var settingsSheet: some View {
        NavigationStack {
            Form {
                Section("Tailscale / 局域网后端地址") {
                    TextField("http://100.x.x.x:3000", text: $serverURLText)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    SecureField("Bearer Token（可选）", text: $authTokenText)
                }
            }
            .navigationTitle("连接设置")
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("取消") { showSettings = false }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button("保存") {
                        if let url = URL(string: serverURLText.trimmingCharacters(in: .whitespacesAndNewlines)) {
                            store.reconfigure(
                                OmniServerConfiguration(
                                    baseURL: url,
                                    authToken: authTokenText.isEmpty ? nil : authTokenText
                                )
                            )
                        }
                        showSettings = false
                    }
                }
            }
        }
    }

    private func approvalSheet(_ request: ApprovalRequest) -> some View {
        VStack(alignment: .leading, spacing: 14) {
            Label("高危操作审批请求", systemImage: "exclamationmark.shield.fill")
                .font(.headline)
                .foregroundStyle(.orange)
            Text("工具：\(request.toolName)")
                .font(.subheadline.monospaced())
            Text(request.summary)
                .font(.body)
                .foregroundStyle(.secondary)
            Spacer()
            HStack(spacing: 12) {
                Button("拒绝", role: .destructive) {
                    Task { await store.replyApproval(request.id, decision: .deny) }
                }
                .buttonStyle(.bordered)
                .frame(maxWidth: .infinity)

                Button("允许一次") {
                    Task { await store.replyApproval(request.id, decision: .approveOnce) }
                }
                .buttonStyle(.borderedProminent)
                .frame(maxWidth: .infinity)
            }
        }
        .padding(20)
    }
}
#endif
