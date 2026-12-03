import AgentCoreKit
import SwiftUI

public struct LauncherView: View {
    @Bindable var store: OmniSessionStore
    let capturedContext: PromptContext?
    let onOpenMainWindow: () -> Void
    let onDismiss: () -> Void

    @State private var draft: String = ""
    @FocusState private var inputFocused: Bool

    public var body: some View {
        VStack(spacing: 0) {
            headerBar
            Divider().opacity(0.35)
            transcriptArea
            if let approval = store.pendingApprovals.first {
                approvalBanner(approval)
            }
            if let errorText = store.lastError, !errorText.isEmpty {
                HStack(spacing: 8) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .foregroundStyle(.red)
                    Text(errorText)
                        .font(.caption)
                        .foregroundStyle(.red)
                        .lineLimit(2)
                    Spacer()
                    Button {
                        store.lastError = nil
                    } label: {
                        Image(systemName: "xmark")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                    }
                    .buttonStyle(.plain)
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 8)
                .background(.red.opacity(0.1))
            }
            Divider().opacity(0.35)
            composerBar
        }
        .frame(minWidth: 680, minHeight: 500)
        .onAppear { inputFocused = true }
    }

    private var headerBar: some View {
        HStack(spacing: 12) {
            Text("MATRIX")
                .font(.system(size: 12, weight: .semibold, design: .monospaced))
                .tracking(2.5)

            Picker("Mode", selection: Binding(
                get: { store.mode },
                set: { store.switchMode($0) }
            )) {
                Text("Chat").tag(InteractionMode.chat)
                Text("Code").tag(InteractionMode.code)
            }
            .pickerStyle(.segmented)
            .frame(width: 132)

            if let app = capturedContext?.activeApp {
                HStack(spacing: 4) {
                    Image(systemName: "app.badge")
                    Text(app)
                        .lineLimit(1)
                }
                .font(.caption2)
                .padding(.horizontal, 8)
                .padding(.vertical, 3)
                .background(.quaternary.opacity(0.6), in: Capsule())
            }

            Spacer()

            Menu {
                ForEach([ModelTier.auto, .local, .cloudFast], id: \.self) { tier in
                    Button {
                        store.currentModelTier = tier
                    } label: {
                        HStack {
                            Text("\(tier.displayTitle(for: store.mode)) (\(tier.sourceBadge))")
                            if store.currentModelTier == tier {
                                Image(systemName: "checkmark")
                            }
                        }
                    }
                }
            } label: {
                HStack(spacing: 5) {
                    Text(store.currentModelTier.displayTitle(for: store.mode))
                        .font(.caption.weight(.medium))
                    Text(store.currentModelTier.sourceBadge)
                        .font(.system(size: 10, design: .monospaced))
                        .foregroundStyle(.secondary)
                }
                .padding(.horizontal, 9)
                .padding(.vertical, 4)
                .background(.quaternary.opacity(0.5), in: RoundedRectangle(cornerRadius: 8))
            }
            .menuStyle(.borderlessButton)

            Button {
                store.startNewSession()
            } label: {
                Image(systemName: "square.and.pencil")
            }
            .buttonStyle(.plain)
            .help("新建对话")

            Button(action: onOpenMainWindow) {
                Image(systemName: "arrow.up.left.and.arrow.down.right")
            }
            .buttonStyle(.plain)
            .help("在主窗口打开")

            Button(action: onDismiss) {
                Image(systemName: "xmark")
                    .foregroundStyle(.secondary)
            }
            .buttonStyle(.plain)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 11)
    }

    private var transcriptArea: some View {
        ScrollViewReader { proxy in
            ScrollView {
                if store.transcript.isEmpty {
                    VStack(spacing: 10) {
                        Spacer(minLength: 90)
                        Text(store.mode == .code ? "准备好开始编码了吗？" : "今天想聊点什么？")
                            .font(.system(size: 22, weight: .regular, design: .serif))
                        Text(
                            store.mode == .code
                                ? "Code 模式 · OpenCode 2.x 与本地工作区工具链"
                                : "Chat 模式 · 本地 MLX 与 Vercel AI Gateway 统一路由"
                        )
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    }
                    .frame(maxWidth: .infinity)
                } else {
                    LazyVStack(alignment: .leading, spacing: 14) {
                        ForEach(store.transcript) { entry in
                            entryRow(entry)
                        }
                        Color.clear.frame(height: 1).id("bottom")
                    }
                    .padding(16)
                }
            }
            .onChange(of: store.transcript.last?.content) { _, _ in
                proxy.scrollTo("bottom", anchor: .bottom)
            }
            .onChange(of: store.transcript.count) { _, _ in
                withAnimation(.easeOut(duration: 0.15)) {
                    proxy.scrollTo("bottom", anchor: .bottom)
                }
            }
        }
    }

    @ViewBuilder
    private func entryRow(_ entry: TranscriptEntry) -> some View {
        if entry.role == .user {
            HStack {
                Spacer(minLength: 60)
                Text(entry.content)
                    .textSelection(.enabled)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                    .background(Color.accentColor.opacity(0.14), in: RoundedRectangle(cornerRadius: 14))
            }
        } else {
            VStack(alignment: .leading, spacing: 6) {
                if !entry.tools.isEmpty {
                    ForEach(entry.tools) { tool in
                        HStack(spacing: 6) {
                            Image(systemName: tool.status == .running ? "gearshape.2" : (tool.status == .success ? "checkmark.circle.fill" : "xmark.circle.fill"))
                                .foregroundStyle(tool.status == .error ? .red : .secondary)
                            Text(tool.toolName)
                                .font(.system(size: 11, design: .monospaced))
                                .foregroundStyle(.secondary)
                        }
                    }
                }
                if !entry.content.isEmpty {
                    Text(entry.content)
                        .textSelection(.enabled)
                        .font(.system(size: 14))
                        .lineSpacing(4)
                }
                if let error = entry.error {
                    Text("✗ \(error)")
                        .font(.system(size: 12, design: .monospaced))
                        .foregroundStyle(.red)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private func approvalBanner(_ request: ApprovalRequest) -> some View {
        HStack(spacing: 10) {
            Image(systemName: "exclamationmark.shield.fill")
                .foregroundStyle(.orange)
            VStack(alignment: .leading, spacing: 2) {
                Text("需要审批 · \(request.toolName)")
                    .font(.caption.weight(.semibold))
                Text(request.summary)
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                    .lineLimit(2)
            }
            Spacer()
            Button("拒绝") {
                Task { await store.replyApproval(request.id, decision: .deny) }
            }
            .buttonStyle(.bordered)
            Button("允许一次") {
                Task { await store.replyApproval(request.id, decision: .approveOnce) }
            }
            .buttonStyle(.borderedProminent)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .background(.orange.opacity(0.12))
    }

    private var composerBar: some View {
        HStack(spacing: 10) {
            TextField(
                store.mode == .code ? "输入编码任务..." : "有什么可以帮你的？",
                text: $draft,
                axis: .vertical
            )
            .textFieldStyle(.plain)
            .lineLimit(1...5)
            .focused($inputFocused)
            .onSubmit { submit() }

            if store.isRunning {
                Button {
                    Task { await store.abortGeneration() }
                } label: {
                    Image(systemName: "stop.circle.fill")
                        .font(.title3)
                        .foregroundStyle(.red)
                }
                .buttonStyle(.plain)
            } else {
                Button(action: submit) {
                    Image(systemName: "arrow.up.circle.fill")
                        .font(.title3)
                }
                .buttonStyle(.plain)
                .disabled(draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
    }

    private func submit() {
        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        draft = ""
        Task {
            await store.sendPrompt(text, context: capturedContext)
        }
    }
}
