#if os(iOS)
import AgentCoreKit
#if canImport(MatrixActivityShared)
import MatrixActivityShared
#endif
import SwiftUI

public struct MatrixIOSWorkbenchView: View {
    @Bindable var store: OmniSessionStore
    let liveActivity: MatrixLiveActivityManager
    var onServerReconfigured: (() -> Void)? = nil

    @State private var showProject = false
    @State private var projectPath = ""
    @State private var draft = ""
    @State private var speech = SpeechInputController()
    @State private var showHistory = false
    @State private var showSettings = false
    @State private var serverURLText = ""
    @State private var authTokenText = ""
    @State private var settingsError: String?
    @State private var expandedActivityIds: Set<String> = []

    public var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                transcriptList
                if store.isRunning {
                    Label(store.taskStatus, systemImage: "waveform")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal)
                }
                Divider()
                inputBar
            }
            .navigationTitle("Matrix")
            .alert("服务器项目目录", isPresented: $showProject) {
                TextField("绝对路径", text: $projectPath).textInputAutocapitalization(.never)
                Button("取消", role: .cancel) {}
                Button("选择") {
                    let path = projectPath.trimmingCharacters(in: .whitespacesAndNewlines)
                    guard !path.isEmpty else { return }
                    Task {
                        let id = store.activeSession?.id
                        do {
                            if let id {
                                _ = try await store.client.updateSessionWorkspace(sessionId: id, workspacePath: path)
                            }
                            if store.activeSession?.id == id { store.workspacePath = path }
                        } catch { store.lastError = error.localizedDescription }
                    }
                }
            }
            .navigationBarTitleDisplayMode(.inline)
            .onAppear {
                if serverURLText.isEmpty {
                    serverURLText = ServerConnectionSettings.savedConfiguration?.baseURL.absoluteString
                        ?? "http://127.0.0.1:3000"
                    authTokenText = ServerConnectionSettings.savedConfiguration?.authToken ?? ""
                }
            }
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button {
                        showHistory = true
                    } label: {
                        Image(systemName: "sidebar.left")
                    }
                }
                ToolbarItem(placement: .principal) {
                    Button {
                        projectPath = store.workspacePath
                        showProject = true
                    } label: {
                        Label(store.workspacePath.isEmpty ? "选择工作区" : URL(fileURLWithPath: store.workspacePath).lastPathComponent, systemImage: "folder")
                    }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Menu {
                        ForEach(localModelOptions, id: \.id) { model in
                            modelMenuButton(
                                title: model.title,
                                isSelected: store.currentModelTier == .local
                                    && store.currentLocalModelId == model.id
                            ) {
                                store.setModelSelection(.local, localModelId: model.id)
                            }
                        }
                        modelMenuButton(
                            title: ModelDisplayName.cloud(
                                store.health?.services.cloud?.model ?? "deepseek-flash"
                            ),
                            isSelected: store.currentModelTier == .cloudFast
                        ) {
                            store.setModelSelection(.cloudFast)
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
            .sheet(item: Binding(
                get: { store.pendingApprovals.isEmpty ? store.pendingForms.first { $0.sessionId == store.activeSession?.id } : nil },
                set: { _ in }
            )) { request in
                TaskQuestionSheet(store: store, request: request)
                    .id(request.id)
                    .interactiveDismissDisabled()
            }
            .onChange(of: store.isRunning ? store.taskStatus : nil) { _, status in
                Task {
                    if let status {
                        await liveActivity.startOrUpdate(
                            sessionTitle: store.activeSession?.title ?? "Matrix Agent",
                            statusLabel: status,
                            mode: store.transcript.last(where: { $0.streaming })?.mode ?? store.mode
                        )
                    } else {
                        await liveActivity.end()
                    }
                }
            }
        }
    }

    private struct TaskQuestionSheet: View {
        let store: OmniSessionStore
        let request: FormRequest
        @State private var answers: [String: FormAnswerValue] = [:]
        @State private var error: String?
        @State private var sending = false

        var body: some View {
            NavigationStack {
                Form {
                    ForEach(request.fields.filter { $0.hidden != true }, id: \.key) { field in
                        Section(field.title ?? field.key) {
                            if let description = field.description { Text(description).foregroundStyle(.secondary) }
                            control(field)
                        }
                    }
                    if let error { Text(error).foregroundStyle(.red) }
                }
                .navigationTitle(request.title)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("取消") { Task { await store.cancelForm(request.id) } }
                    }
                    ToolbarItem(placement: .confirmationAction) {
                        Button("提交") { submit() }
                    }
                }
                .disabled(sending)
                .onAppear {
                    for field in request.fields {
                        if let value = field.default { answers[field.key] = value }
                        else if field.type == "boolean" { answers[field.key] = .bool(false) }
                        else if field.type == "multiselect" { answers[field.key] = .list([]) }
                    }
                }
            }
        }

        @ViewBuilder private func control(_ field: FormField) -> some View {
            let key = field.key
            if field.type == "boolean" {
                Toggle("是", isOn: Binding(get: { answers[key] == .bool(true) }, set: { answers[key] = .bool($0) }))
            } else if field.type == "external" {
                Text(field.url ?? "").textSelection(.enabled)
            } else if let options = field.options, !options.isEmpty {
                ForEach(options, id: \.value) { option in
                    let multi = field.type == "multiselect"
                    let values = selection(key)
                    let selected = multi ? values.contains(option.value) : answers[key] == .text(option.value)
                    Button {
                        if multi {
                            answers[key] = .list(selected ? values.filter { $0 != option.value } : values + [option.value])
                        } else { answers[key] = .text(option.value) }
                    } label: {
                        Label(option.label, systemImage: selected ? "checkmark.circle.fill" : "circle")
                    }
                }
            } else {
                TextField(field.placeholder ?? "请输入", text: Binding(get: {
                    if case .text(let value) = answers[key] { return value }
                    if case .number(let value) = answers[key] { return String(value) }
                    return ""
                }, set: { answers[key] = .text($0) }))
            }
        }

        private func selection(_ key: String) -> [String] {
            if case .list(let values) = answers[key] { return values }
            return []
        }

        private func submit() {
            var result: [String: FormAnswerValue] = [:]
            for field in request.fields where field.type != "external" {
                var value = answers[field.key]
                if case .text(let text) = value {
                    if text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { value = nil }
                    else if field.type == "integer" || field.type == "number" {
                        guard let number = Double(text), number.isFinite,
                              field.type != "integer" || number.rounded() == number else {
                            error = "请输入有效数字：\(field.title ?? field.key)"
                            return
                        }
                        value = .number(number)
                    }
                }
                if field.required == true && (value == nil || value == .list([])) {
                    error = "请填写：\(field.title ?? field.key)"
                    return
                }
                result[field.key] = value
            }
            sending = true
            Task {
                defer { sending = false }
                do { try await store.replyForm(request.id, answer: result) }
                catch { self.error = error.localizedDescription }
            }
        }
    }

    private var transcriptList: some View {
        ScrollView {
            if store.transcript.isEmpty {
                VStack(spacing: 10) {
                    Spacer(minLength: 100)
                    Text("今天想完成什么？")
                        .font(.system(.title2, design: .serif))
                    Text("\(currentModelTitle) · \(store.currentModelTier.sourceBadge)")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity)
            } else {
                LazyVStack(alignment: .leading, spacing: 14) {
                    ForEach(store.transcript) { entry in
                        if entry.role == .user {
                            VStack(alignment: .trailing, spacing: 4) {
                                HStack {
                                    Spacer(minLength: 48)
                                    Text(entry.content)
                                        .padding(.horizontal, 14)
                                        .padding(.vertical, 9)
                                        .background(
                                            (entry.failed ? Color.red : Color.accentColor).opacity(0.15),
                                            in: RoundedRectangle(cornerRadius: 16)
                                        )
                                        .overlay(
                                            RoundedRectangle(cornerRadius: 16)
                                                .strokeBorder(entry.failed ? Color.red.opacity(0.4) : Color.clear, lineWidth: 1)
                                        )
                                }
                                if entry.failed {
                                    HStack(spacing: 8) {
                                        Text(entry.error.map { "发送失败：" + $0 } ?? "发送失败")
                                            .font(.caption)
                                            .foregroundStyle(.red)
                                        if !store.isRunning {
                                            Button("重试") {
                                                Task { await store.retryFailedMessage(messageId: entry.id) }
                                            }
                                            .font(.caption.weight(.medium))
                                        }
                                    }
                                }
                            }
                        } else {
                            VStack(alignment: .leading, spacing: 6) {
                                let groups = TranscriptGrouping.groups(entry.parts)
                                ForEach(Array(groups.enumerated()), id: \.element.id) { index, group in
                                    switch group {
                                    case .text(let part):
                                        if let text = part.text, !text.isEmpty {
                                            Text(text)
                                                .textSelection(.enabled)
                                                .font(.body)
                                        }
                                    case .activity(let id, let activityParts):
                                        assistantActivityGroup(
                                            id: id,
                                            parts: activityParts,
                                            active: entry.streaming && index == groups.count - 1
                                        )
                                    }
                                }
                                if !entry.parts.isEmpty,
                                   !entry.parts.contains(where: {
                                       $0.kind == .text
                                           && !($0.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                                   }), entry.error == nil, !entry.streaming {
                                    Text(entry.interrupted
                                         ? "本轮已中断，未生成文字回答。"
                                         : "本轮未生成文字回答，上方保留了思考与工具调用。")
                                        .font(.caption.monospaced())
                                        .foregroundStyle(.secondary)
                                }

                                if !entry.diffs.isEmpty {
                                    ForEach(entry.diffs) { diff in
                                        DisclosureGroup {
                                            DiffDetailView(diff: diff)
                                        } label: {
                                            Label(diff.filePath, systemImage: "doc.badge.plus")
                                                .font(.caption.monospaced())
                                                .foregroundStyle(.orange)
                                        }
                                    }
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

    private struct LocalModelOption: Identifiable {
        let id: String
        let title: String
    }

    private var localModelOptions: [LocalModelOption] {
        let configured = store.availableLocalModels.map { (id: $0.id, role: $0.role) }
        let fallback: [(id: String, role: String)] =
            [(ModelDefaults.mlxModel, "primary")]
        return (configured.isEmpty ? fallback : configured).map {
            LocalModelOption(id: $0.id, title: ModelDisplayName.local($0.id))
        }
    }

    private var currentModelTitle: String {
        if store.currentModelTier == .local {
            return ModelDisplayName.local(store.currentLocalModelId)
        }
        return ModelDisplayName.cloud(store.health?.services.cloud?.model ?? "deepseek-flash")
    }

    private func modelMenuButton(
        title: String,
        isSelected: Bool,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            Label(title, systemImage: isSelected ? "checkmark" : "cpu")
        }
    }

    private func activityDurationLabel(_ summary: TranscriptActivitySummary) -> String {
        guard let start = summary.startedAt, let end = summary.completedAt else { return "" }
        let seconds = max(0.1, end.timeIntervalSince(start))
        if seconds < 60 { return String(format: "%.1fs", seconds) }
        let minutes = Int(seconds / 60)
        let remainder = Int(seconds.truncatingRemainder(dividingBy: 60))
        return "\(minutes)m \(remainder)s"
    }

    @ViewBuilder
    private func assistantActivityGroup(
        id: String,
        parts: [TranscriptPart],
        active: Bool
    ) -> some View {
        let summary = TranscriptGrouping.summarize(parts)
        let duration = activityDurationLabel(summary)
        let label = active ? "正在执行…" : (duration.isEmpty ? "执行过程" : "已工作 \(duration)")
        let meta = [
            summary.toolCount > 0 ? "\(summary.toolCount) 工具" : "",
            summary.reasoningCount > 0 ? "\(summary.reasoningCount) 思考" : ""
        ].filter { !$0.isEmpty }.joined(separator: " · ")
        let dotColor: Color = summary.hasError
            ? .red
            : (summary.running || active ? .orange : .green)
        // Collapsed by default: only the summary header is visible. `active`
        // still drives the "正在执行…" label / dot, but never force-expands.
        let expanded = expandedActivityIds.contains(id)

        DisclosureGroup(
            isExpanded: Binding(
                get: { expanded },
                set: { isOn in
                    if isOn {
                        expandedActivityIds.insert(id)
                    } else {
                        expandedActivityIds.remove(id)
                    }
                }
            )
        ) {
            VStack(alignment: .leading, spacing: 6) {
                ForEach(parts, id: \.partId) { part in
                    switch part.kind {
                    case .reasoning:
                        if let text = part.text, !text.isEmpty {
                            Text(text)
                                .font(.caption)
                                .foregroundStyle(.secondary)
                                .textSelection(.enabled)
                        }
                    case .tool:
                        toolLabel(part)
                    case .text:
                        EmptyView()
                    }
                }
            }
            .padding(.leading, 8)
            .overlay(alignment: .leading) {
                Rectangle()
                    .fill(Color.secondary.opacity(0.25))
                    .frame(width: 1)
            }
            .padding(.top, 4)
        } label: {
            HStack(spacing: 6) {
                Circle()
                    .fill(dotColor)
                    .frame(width: 6, height: 6)
                Text(label)
                    .font(.caption.weight(.medium))
                    .foregroundStyle(.secondary)
                Spacer(minLength: 6)
                if !meta.isEmpty {
                    Text(meta)
                        .font(.system(.caption2, design: .monospaced))
                        .foregroundStyle(.tertiary)
                }
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .background(.quaternary.opacity(0.35), in: RoundedRectangle(cornerRadius: 10))
    }

    @ViewBuilder
    private func toolLabel(_ part: TranscriptPart) -> some View {
        let status = part.status
        Label(
            part.toolName ?? "tool",
            systemImage: status == .error
                ? "xmark.circle"
                : (status == .running ? "gearshape.2" : "checkmark.circle")
        )
        .font(.caption.monospaced())
        .foregroundStyle(status == .error ? .red : .secondary)
    }

    private var inputBar: some View {
        HStack(spacing: 10) {
            Menu {
                Picker("模式", selection: $store.turnMode) {
                    Text("聊天").tag(TurnMode.chat)
                    Label("编程", systemImage: "chevron.left.forwardslash.chevron.right").tag(TurnMode.code)
                    Label("图片", systemImage: "photo").tag(TurnMode.image)
                }
            } label: {
                if store.turnMode == .chat { Image(systemName: "plus.circle").font(.title2) }
                else { Text(store.turnMode == .code ? "编程" : "图片") }
            }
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
                "询问问题或描述任务…",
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
            .navigationTitle("历史记录")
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
                Section {
                    TextField("http://100.x.x.x:3000", text: $serverURLText)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .keyboardType(.URL)
                    SecureField("Bearer Token（可选）", text: $authTokenText)
                } header: {
                    Text("Tailscale / 局域网后端地址")
                } footer: {
                    VStack(alignment: .leading, spacing: 4) {
                        if let settingsError {
                            Text(settingsError)
                                .font(.caption2)
                                .foregroundStyle(.red)
                        }
                        Text("地址与令牌会持久保存，重启 App 后自动连接。留空 Token 时本地回环仍可免鉴权访问。")
                            .font(.caption2)
                    }
                }
            }
            .navigationTitle("连接设置")
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("取消") {
                        settingsError = nil
                        showSettings = false
                    }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button("保存") {
                        let trimmed = serverURLText.trimmingCharacters(in: .whitespacesAndNewlines)
                        guard let url = URL(string: trimmed),
                              let scheme = url.scheme?.lowercased(),
                              scheme == "http" || scheme == "https",
                              let host = url.host,
                              !host.isEmpty else {
                            settingsError = "请输入有效的 http:// 或 https:// 服务器地址"
                            return
                        }
                        settingsError = nil
                        let configuration = OmniServerConfiguration(
                            baseURL: url,
                            authToken: authTokenText.isEmpty ? nil : authTokenText
                        )
                        ServerConnectionSettings.savedConfiguration = configuration
                        store.reconfigure(configuration)
                        onServerReconfigured?()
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
