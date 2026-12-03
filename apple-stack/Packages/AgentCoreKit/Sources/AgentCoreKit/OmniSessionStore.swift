import Foundation
import Observation

public struct TranscriptToolItem: Sendable, Identifiable, Equatable {
    public var id: String { callId }
    public let callId: String
    public let toolName: String
    public var status: ToolStatus

    public enum ToolStatus: String, Sendable, Equatable {
        case running
        case success
        case error
    }
}

public struct TranscriptEntry: Sendable, Identifiable, Equatable {
    public let id: String
    public let role: MessageRole
    public let mode: InteractionMode
    public var modelId: String?
    public var content: String
    public var reasoning: String
    public var tools: [TranscriptToolItem]
    public var diffs: [CodeDiffPayload]
    public var streaming: Bool
    public var error: String?
    public let createdAt: String
}

/// Shared `@Observable @MainActor` state machine powering both macOS and iOS apps.
@Observable
@MainActor
public final class OmniSessionStore {
    public private(set) var platform: ClientPlatform
    public private(set) var client: OmniAPIClient

    public var mode: InteractionMode = .chat
    public var modelTierByMode: [InteractionMode: ModelTier] = [.chat: .local, .code: .cloudFast]
    public var workspacePath: String = ""

    public private(set) var sessions: [OmniSession] = []
    public private(set) var activeSession: OmniSession?
    public private(set) var transcript: [TranscriptEntry] = []
    public private(set) var pendingApprovals: [ApprovalRequest] = []
    public private(set) var health: OmniHealthStatus?
    public private(set) var connectionState: ConnectionState = .idle
    public private(set) var isRunning: Bool = false
    public var lastError: String?

    public var currentModelTier: ModelTier {
        get { modelTierByMode[mode] ?? (mode == .code ? .cloudFast : .local) }
        set { modelTierByMode[mode] = newValue }
    }

    public var modeSessions: [OmniSession] {
        sessions.filter { $0.mode == mode }
    }

    private var sseTask: Task<Void, Never>?
    private var selectSeq: Int = 0

    public init(configuration: OmniServerConfiguration = .localDefault, platform: ClientPlatform) {
        self.platform = platform
        self.client = OmniAPIClient(config: configuration)
    }

    public func reconfigure(_ configuration: OmniServerConfiguration) {
        sseTask?.cancel()
        self.client = OmniAPIClient(config: configuration)
        start()
    }

    public func start() {
        sseTask?.cancel()
        Task { await refreshAll() }

        let stream = client.sseStream().subscribe(sessionId: nil) { [weak self] state in
            Task { @MainActor in
                self?.connectionState = state
            }
        }

        sseTask = Task { [weak self] in
            do {
                for try await event in stream {
                    self?.handle(event)
                }
            } catch {
                self?.connectionState = .disconnected
            }
        }
    }

    public func stop() {
        sseTask?.cancel()
        sseTask = nil
    }

    public func refreshAll() async {
        do {
            async let list = client.listSessions()
            async let approvals = client.listPendingApprovals()
            async let healthStatus = client.getHealth()
            self.sessions = try await list
            self.pendingApprovals = try await approvals
            self.health = try? await healthStatus
            if workspacePath.isEmpty, let ws = try? await client.listWorkspaces() {
                workspacePath = ws.defaultWorkspace
            }
        } catch {
            lastError = error.localizedDescription
        }
    }

    /// Strict Chat / Code isolation: switching mode always opens a clean new session in target mode.
    public func switchMode(_ nextMode: InteractionMode) {
        guard nextMode != mode else { return }
        mode = nextMode
        startNewSession()
    }

    public func startNewSession() {
        selectSeq += 1
        activeSession = nil
        transcript = []
        isRunning = false
        lastError = nil
    }

    public func selectSession(_ sessionId: String) async {
        selectSeq += 1
        let currentSeq = selectSeq
        do {
            let (session, messages, activeStream) = try await client.getSession(sessionId: sessionId)
            guard currentSeq == selectSeq else { return }
            activeSession = session
            mode = session.mode
            modelTierByMode[session.mode] = session.modelTier
            if session.mode == .code, let ws = session.workspacePath {
                workspacePath = ws
            }
            var mapped = messages.map {
                TranscriptEntry(
                    id: $0.id,
                    role: $0.role,
                    mode: $0.mode,
                    modelId: $0.metadata?.modelId,
                    content: $0.content,
                    reasoning: $0.metadata?.reasoning ?? "",
                    tools: ($0.metadata?.tools ?? []).map {
                        TranscriptToolItem(
                            callId: $0.callId,
                            toolName: $0.toolName,
                            status: TranscriptToolItem.ToolStatus(rawValue: $0.status) ?? .success
                        )
                    },
                    diffs: $0.metadata?.diffs ?? [],
                    streaming: false,
                    error: nil,
                    createdAt: $0.createdAt
                )
            }
            if let live = activeStream, !mapped.contains(where: { $0.id == live.messageId }) {
                mapped.append(
                    TranscriptEntry(
                        id: live.messageId,
                        role: .assistant,
                        mode: live.engine == .opencode ? .code : .chat,
                        modelId: live.modelId,
                        content: live.content,
                        reasoning: live.reasoning,
                        tools: live.tools.map {
                            TranscriptToolItem(
                                callId: $0.callId,
                                toolName: $0.toolName,
                                status: TranscriptToolItem.ToolStatus(rawValue: $0.status) ?? .running
                            )
                        },
                        diffs: live.diffs,
                        streaming: true,
                        error: nil,
                        createdAt: live.startedAt
                    )
                )
                transcript = mapped
                isRunning = true
            } else {
                transcript = mapped
                isRunning = false
            }
        } catch {
            guard currentSeq == selectSeq else { return }
            lastError = error.localizedDescription
        }
    }

    public func sendPrompt(_ rawText: String, context: PromptContext? = nil) async {
        let content = rawText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !content.isEmpty else { return }
        lastError = nil

        do {
            let session: OmniSession
            if let existing = activeSession {
                session = existing
            } else {
                let created = try await client.createSession(
                    mode: mode,
                    title: String(content.prefix(56)),
                    workspacePath: mode == .code && !workspacePath.isEmpty ? workspacePath : nil,
                    modelTier: currentModelTier
                )
                activeSession = created
                upsertSession(created)
                session = created
            }

            transcript.append(
                TranscriptEntry(
                    id: "user-\(UUID().uuidString)",
                    role: .user,
                    mode: session.mode,
                    modelId: nil,
                    content: content,
                    reasoning: "",
                    tools: [],
                    diffs: [],
                    streaming: false,
                    error: nil,
                    createdAt: ISO8601DateFormatter().string(from: Date())
                )
            )

            isRunning = true
            _ = try await client.sendMessage(
                sessionId: session.id,
                content: content,
                platform: platform,
                modelTier: currentModelTier,
                context: context
            )
        } catch {
            isRunning = false
            lastError = error.localizedDescription
        }
    }

    public func abortGeneration() async {
        isRunning = false
        for idx in transcript.indices where transcript[idx].streaming {
            transcript[idx].streaming = false
        }
        if let sid = activeSession?.id {
            try? await client.abortSession(sessionId: sid)
        }
    }

    public func replyApproval(_ approvalId: String, decision: ApprovalDecision) async {
        do {
            _ = try await client.submitApproval(
                approvalId: approvalId,
                decision: decision,
                platform: platform
            )
            pendingApprovals.removeAll { $0.id == approvalId }
        } catch {
            lastError = error.localizedDescription
        }
    }

    public func deleteSession(_ sessionId: String) async {
        do {
            try await client.deleteSession(sessionId: sessionId)
            sessions.removeAll { $0.id == sessionId }
            if activeSession?.id == sessionId {
                startNewSession()
            }
        } catch {
            lastError = error.localizedDescription
        }
    }

    public func renameSession(_ sessionId: String, title: String) async {
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        do {
            let updated = try await client.renameSession(sessionId: sessionId, title: trimmed)
            upsertSession(updated)
            if activeSession?.id == updated.id {
                activeSession = updated
            }
        } catch {
            lastError = error.localizedDescription
        }
    }

    public func recallMessage(at index: Int) async -> String? {
        guard transcript.indices.contains(index), transcript[index].role == .user else { return nil }
        let recalled = transcript[index].content
        let persistedBefore = transcript.prefix(index).filter {
            $0.role == .user || ($0.role == .assistant && $0.error == nil)
        }.count
        do {
            if let sid = activeSession?.id {
                try await client.truncateSession(sessionId: sid, keepCount: persistedBefore)
            }
            isRunning = false
            transcript = Array(transcript.prefix(index))
            return recalled
        } catch {
            lastError = error.localizedDescription
            return nil
        }
    }

    public func regenerateMessage(at index: Int) async {
        guard transcript.indices.contains(index), transcript[index].role == .assistant else { return }
        guard let userIndex = transcript.prefix(index).lastIndex(where: { $0.role == .user }) else { return }
        let prompt = transcript[userIndex].content
        let persistedBefore = transcript.prefix(userIndex).filter {
            $0.role == .user || ($0.role == .assistant && $0.error == nil)
        }.count
        do {
            if let sid = activeSession?.id {
                try await client.truncateSession(sessionId: sid, keepCount: persistedBefore)
            }
            isRunning = false
            transcript = Array(transcript.prefix(userIndex))
            await sendPrompt(prompt)
        } catch {
            lastError = error.localizedDescription
        }
    }

    public func editAndResendMessage(at index: Int, newContent: String) async {
        let trimmed = newContent.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, transcript.indices.contains(index), transcript[index].role == .user else { return }
        let persistedBefore = transcript.prefix(index).filter {
            $0.role == .user || ($0.role == .assistant && $0.error == nil)
        }.count
        do {
            if let sid = activeSession?.id {
                try await client.truncateSession(sessionId: sid, keepCount: persistedBefore)
            }
            isRunning = false
            transcript = Array(transcript.prefix(index))
            await sendPrompt(trimmed)
        } catch {
            lastError = error.localizedDescription
        }
    }

    private func upsertSession(_ session: OmniSession) {
        if let idx = sessions.firstIndex(where: { $0.id == session.id }) {
            sessions[idx] = session
        } else {
            sessions.insert(session, at: 0)
        }
    }

    private func handle(_ event: OmniSSEEvent) {
        switch event {
        case .sessionUpdated(let session):
            upsertSession(session)
            if activeSession?.id == session.id {
                activeSession = session
            }

        case .approvalRequired(_, let request):
            if !pendingApprovals.contains(where: { $0.id == request.id }) {
                pendingApprovals.append(request)
            }

        case .approvalResolved(_, let approvalId, _):
            pendingApprovals.removeAll { $0.id == approvalId }

        case .messageStarted(let sessionId, let messageId, _, let modelId):
            guard sessionId == activeSession?.id else { return }
            isRunning = true
            if !transcript.contains(where: { $0.id == messageId }) {
                transcript.append(
                    TranscriptEntry(
                        id: messageId,
                        role: .assistant,
                        mode: mode,
                        modelId: modelId,
                        content: "",
                        reasoning: "",
                        tools: [],
                        diffs: [],
                        streaming: true,
                        error: nil,
                        createdAt: ISO8601DateFormatter().string(from: Date())
                    )
                )
            }

        case .messageDelta(let sessionId, let messageId, let delta, let reasoningDelta):
            guard sessionId == activeSession?.id else { return }
            isRunning = true
            if let idx = transcript.firstIndex(where: { $0.id == messageId }) {
                transcript[idx].content += delta
                if let r = reasoningDelta, !r.isEmpty {
                    transcript[idx].reasoning += r
                }
                transcript[idx].streaming = true
            } else {
                transcript.append(
                    TranscriptEntry(
                        id: messageId,
                        role: .assistant,
                        mode: mode,
                        modelId: nil,
                        content: delta,
                        reasoning: reasoningDelta ?? "",
                        tools: [],
                        diffs: [],
                        streaming: true,
                        error: nil,
                        createdAt: ISO8601DateFormatter().string(from: Date())
                    )
                )
            }

        case .messageCompleted(let sessionId, let messageId, let content, _, let modelId, _):
            guard sessionId == activeSession?.id else { return }
            isRunning = false
            if let idx = transcript.firstIndex(where: { $0.id == messageId }) {
                if !content.isEmpty { transcript[idx].content = content }
                if let modelId { transcript[idx].modelId = modelId }
                transcript[idx].streaming = false
            }

        case .toolCall(let sessionId, let callId, _, let toolName, _):
            guard sessionId == activeSession?.id, let idx = transcript.indices.last else { return }
            transcript[idx].tools.append(
                TranscriptToolItem(callId: callId, toolName: toolName, status: .running)
            )

        case .toolResult(let sessionId, let callId, _, _, let ok):
            guard sessionId == activeSession?.id, let idx = transcript.indices.last else { return }
            if let tIdx = transcript[idx].tools.firstIndex(where: { $0.callId == callId }) {
                transcript[idx].tools[tIdx].status = ok ? .success : .error
            }

        case .codeDiff(let sessionId, let diff):
            guard sessionId == activeSession?.id, let idx = transcript.indices.last else { return }
            transcript[idx].diffs.append(diff)

        case .error(let sessionId, _, let message, _):
            guard sessionId == activeSession?.id else { return }
            isRunning = false
            lastError = message
            if let idx = transcript.indices.last, transcript[idx].streaming {
                transcript[idx].streaming = false
                transcript[idx].error = message
            }

        case .heartbeat, .unknown:
            break
        }
    }
}
