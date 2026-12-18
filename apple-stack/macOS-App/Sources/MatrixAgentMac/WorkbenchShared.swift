import AgentCoreKit
import AppKit
import SwiftUI

/// Shared quick-prompt catalog for the main workbench hero and floating launcher.
struct WorkbenchQuickPrompt: Identifiable, Sendable {
    let label: String
    let prompt: String
    let mode: InteractionMode

    var id: String { label }
}

enum WorkbenchDefaults {
    static let quickPrompts: [WorkbenchQuickPrompt] = [
        WorkbenchQuickPrompt(
            label: "今日日程与备忘",
            prompt: "帮我查看今天的日历日程，并整理需要优先处理的事项",
            mode: .chat
        ),
        WorkbenchQuickPrompt(
            label: "打开 Chrome 搜索",
            prompt: "打开 Chrome 搜索 OpenCode 2.0 最新特性",
            mode: .chat
        ),
        WorkbenchQuickPrompt(label: "分析当前项目", prompt: "分析当前项目", mode: .code),
        WorkbenchQuickPrompt(
            label: "检查 Git 变更",
            prompt: "检查当前工作区的 Git 状态与最近提交",
            mode: .code
        ),
    ]
}

/// Shared hero heading (logo + title + subtitle) used by the main workbench
/// empty state and the floating launcher.
struct WorkbenchHeroHeader: View {
    let palette: ClaudePalette

    var body: some View {
        VStack(spacing: 8) {
            HStack(spacing: 12) {
                MatrixLogoView(size: 34, ink: palette.ink, accent: palette.terracotta)
                Text("今天想完成什么？")
                    .font(.system(size: 30, weight: .regular, design: .serif))
                    .foregroundStyle(palette.ink)
            }
            Text("可以直接提问，也可以选择工作区处理项目任务。")
                .font(.system(size: 13))
                .foregroundStyle(palette.inkDim)
        }
    }
}

/// Shared quick prompt capsules.
struct WorkbenchQuickPromptBar: View {
    let palette: ClaudePalette
    let prompts: [WorkbenchQuickPrompt]
    let onSelect: (WorkbenchQuickPrompt) -> Void

    var body: some View {
        HStack(spacing: 8) {
            ForEach(prompts) { item in
                Button {
                    onSelect(item)
                } label: {
                    Text(item.label)
                        .font(.system(size: 12))
                        .foregroundStyle(palette.inkMuted)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 6)
                        .background(palette.surface, in: Capsule())
                        .overlay(Capsule().strokeBorder(palette.border, lineWidth: 1))
                }
                .buttonStyle(.wideHitPlain)
            }
        }
    }
}

/// Shared pending approval banner. `compact` preserves the launcher's tighter
/// spacing/button sizing while sharing the same approval interaction logic.
struct WorkbenchApprovalBanner: View {
    let store: OmniSessionStore
    let request: ApprovalRequest
    let palette: ClaudePalette
    var compact = false

    var body: some View {
        HStack(spacing: compact ? 10 : 10) {
            Image(systemName: "exclamationmark.shield.fill")
                .foregroundStyle(palette.amber)
            VStack(alignment: .leading, spacing: 2) {
                Text("需要审批 · \(request.toolName)")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(palette.ink)
                Text(request.summary)
                    .font(.system(size: compact ? 11 : 11.5))
                    .foregroundStyle(palette.inkMuted)
                    .lineLimit(2)
            }
            if compact {
                Spacer(minLength: 8)
            } else {
                Spacer()
            }
            Button("拒绝") {
                Task { await store.replyApproval(request.id, decision: .deny) }
            }
            .buttonStyle(.bordered)
            .controlSize(compact ? .small : .regular)

            Button("允许一次") {
                Task { await store.replyApproval(request.id, decision: .approveOnce) }
            }
            .buttonStyle(.borderedProminent)
            .tint(compact ? palette.amber : palette.terracotta)
            .controlSize(compact ? .small : .regular)
        }
        .padding(.horizontal, compact ? 12 : 16)
        .padding(.vertical, compact ? 12 : 10)
        .background(
            palette.amber.opacity(compact ? 0.1 : 0.12),
            in: RoundedRectangle(cornerRadius: 12)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 12)
                .strokeBorder(
                    palette.amber.opacity(compact ? 0.25 : 0.35),
                    lineWidth: 1
                )
        )
    }
}

/// Shared error banner. `compact` preserves the launcher's visual variant.
struct WorkbenchErrorBanner: View {
    let store: OmniSessionStore
    let message: String
    let palette: ClaudePalette
    var compact = false

    var body: some View {
        HStack(spacing: compact ? 9 : 8) {
            Image(systemName: "exclamationmark.triangle.fill")
                .foregroundStyle(palette.crimson)
            Text(message)
                .font(.system(size: compact ? 11.5 : 12))
                .foregroundStyle(compact ? palette.inkMuted : palette.crimson)
                .lineLimit(2)
            Spacer(minLength: compact ? 8 : nil)
            Button {
                store.lastError = nil
            } label: {
                if compact {
                    Image(systemName: "xmark")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(palette.inkDim)
                        .frame(width: 24, height: 24)
                } else {
                    Image(systemName: "xmark")
                        .font(.caption2)
                        .foregroundStyle(palette.inkDim)
                }
            }
            .buttonStyle(.wideHitPlain)
            .accessibilityLabel(compact ? "关闭错误提示" : "关闭错误")
        }
        .padding(.horizontal, compact ? 12 : 14)
        .padding(.vertical, compact ? 9 : 8)
        .background(
            palette.crimson.opacity(compact ? 0.09 : 0.1),
            in: RoundedRectangle(cornerRadius: compact ? 12 : 10)
        )
        .overlay {
            if compact {
                RoundedRectangle(cornerRadius: 12)
                    .strokeBorder(palette.crimson.opacity(0.2), lineWidth: 1)
            }
        }
    }
}

/// Wraps `QuestionFormBanner` with the shared Matrix submit/cancel interaction.
struct PendingQuestionFormBanner: View {
    let store: OmniSessionStore
    let form: FormRequest
    let palette: ClaudePalette

    var body: some View {
        QuestionFormBanner(
            form: form,
            palette: palette,
            onReply: { formId, answer in
                Task {
                    do {
                        try await store.replyForm(formId, answer: answer)
                    } catch {
                        store.lastError = "提交回答失败：\(error.localizedDescription)"
                    }
                }
            },
            onCancel: { formId in
                Task { await store.cancelForm(formId) }
            }
        )
    }
}

/// Pending form / approval / error stack shared by the main workbench and
/// floating launcher. The `compact` variant preserves launcher spacing and
/// bottom transitions.
struct WorkbenchPendingBanners: View {
    let store: OmniSessionStore
    let palette: ClaudePalette
    let compact: Bool

    private var edgeTransition: AnyTransition {
        compact ? .move(edge: .bottom).combined(with: .opacity) : .identity
    }

    var body: some View {
        Group {
            if let form = store.pendingForms.first {
                PendingQuestionFormBanner(store: store, form: form, palette: palette)
                    .padding(.horizontal, compact ? 16 : 24)
                    .padding(.bottom, compact ? 10 : 8)
                    .transition(edgeTransition)
            }
            if let approval = store.pendingApprovals.first {
                WorkbenchApprovalBanner(
                    store: store,
                    request: approval,
                    palette: palette,
                    compact: compact
                )
                .frame(maxWidth: compact ? .infinity : 780)
                .padding(.horizontal, compact ? 16 : 24)
                .padding(.bottom, compact ? 10 : 6)
                .transition(edgeTransition)
            }
            if let errorText = store.lastError, !errorText.isEmpty {
                WorkbenchErrorBanner(
                    store: store,
                    message: errorText,
                    palette: palette,
                    compact: compact
                )
                .padding(.horizontal, compact ? 16 : 24)
                .padding(.bottom, compact ? 10 : 6)
                .transition(edgeTransition)
            }
        }
    }
}

/// Shared WKWebView transcript surface for the main workbench and launcher.
/// Both mount the same markdown bundle but own independent bridge instances
/// supplied through the SwiftUI environment.
struct WorkbenchTranscriptSurface: View {
    let store: OmniSessionStore
    let onRecall: (String) -> Void

    @Environment(MarkdownWebBridge.self) private var webBridge
    @State private var webSync = TranscriptBridgeSync()

    var body: some View {
        MarkdownSessionWebView(
            onOpenLink: { url in
                if let url = WebIntentGuard.browserSafeURL(url) {
                    NSWorkspace.shared.open(url)
                }
            },
            onFileAction: { action, filePath, _ in
                guard let url = WebIntentGuard.safeguardedFileURL(
                    filePath,
                    workspaceRoot: store.workspacePath,
                    forOpenInEditor: action == "openInEditor"
                ) else {
                    return
                }
                if action == "openInEditor" {
                    NSWorkspace.shared.open(url)
                } else {
                    NSWorkspace.shared.activateFileViewerSelecting([url])
                }
            },
            onRegenerate: { messageId in
                guard !store.isRunning,
                    let idx = store.transcript.lastIndex(where: { $0.id == messageId }),
                    store.transcript[idx].role == .assistant
                else { return }
                Task { await store.regenerateMessage(at: idx) }
            },
            onRecallMessage: { messageId in
                guard let idx = store.transcript.lastIndex(where: { $0.id == messageId }),
                    store.transcript[idx].role == .user
                else { return }
                Task {
                    if let recalled = await store.recallMessage(at: idx) {
                        onRecall(recalled)
                    }
                }
            },
            onRetryMessage: { messageId in
                guard !store.isRunning else { return }
                Task { await store.retryFailedMessage(messageId: messageId) }
            },
            onEditMessage: { messageId, newContent in
                guard !store.isRunning,
                    let idx = store.transcript.lastIndex(where: { $0.id == messageId }),
                    store.transcript[idx].role == .user
                else { return }
                Task { await store.editAndResendMessage(at: idx, newContent: newContent) }
            }
        )
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .onAppear {
            sync(store.transcript)
        }
        .onChange(of: store.transcript) { _, entries in
            sync(entries)
        }
        .onChange(of: store.pendingForms.count) { _, _ in
            sync(store.transcript)
        }
    }

    private func sync(_ entries: [TranscriptEntry]) {
        webSync.sync(
            entries,
            bridge: webBridge,
            hideRunningQuestion: !store.pendingForms.isEmpty
        )
    }
}

/// Shared NSOpenPanel workspace picker for the main workbench and launcher.
enum WorkbenchWorkspacePicker {
    @MainActor
    static func present(store: OmniSessionStore, onModalReveal: (() -> Void)? = nil) {
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.allowsMultipleSelection = false
        panel.prompt = "选择项目目录"
        if !store.workspacePath.isEmpty {
            panel.directoryURL = URL(fileURLWithPath: store.workspacePath)
        }
        if panel.runModal() == .OK, let url = panel.url {
            let path = url.path
            store.workspacePath = path
            if let active = store.activeSession {
                Task {
                    _ = try? await store.client.updateSessionWorkspace(
                        sessionId: active.id,
                        workspacePath: path
                    )
                }
            }
        }
        onModalReveal?()
    }
}
