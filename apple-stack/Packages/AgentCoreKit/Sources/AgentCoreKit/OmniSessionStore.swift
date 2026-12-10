import Foundation
import Observation

public struct TranscriptToolItem: Sendable, Identifiable, Equatable {
    public var id: String { callId }
    public let callId: String
    public let toolName: String
    public var status: ToolStatus
    /// Tool invocation args and raw result payload, mirrored from
    /// `ActiveStreamToolSnapshot` / `TranscriptPart`. Legacy (parts-less)
    /// turns need them so the WebView can render image results exactly
    /// like the Web workbench's `ImageGenerationCard`.
    public var args: [String: JSONValue]?
    public var result: JSONValue?
    public var startedAt: String?
    public var completedAt: String?

    public init(
        callId: String,
        toolName: String,
        status: ToolStatus,
        args: [String: JSONValue]? = nil,
        result: JSONValue? = nil,
        startedAt: String? = nil,
        completedAt: String? = nil
    ) {
        self.callId = callId
        self.toolName = toolName
        self.status = status
        self.args = args
        self.result = result
        self.startedAt = startedAt
        self.completedAt = completedAt
    }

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
    /// Authoritative ordered parts; completed turns render these instead of the
    /// flattened content/tools fields.
    public var parts: [TranscriptPart] = []
    public var finish: String? = nil
    public var interrupted: Bool = false
    public var diffs: [CodeDiffPayload]
    public var streaming: Bool
    public var error: String?
    public let createdAt: String
    /// Completion timestamp (ISO); set when the turn finishes streaming.
    public var completedAt: String? = nil
    /// Token usage reported by `message.completed` (cloud models).
    public var usage: TokenUsage? = nil
    /// True while the user message has no DB row yet (a queued turn whose
    /// prompt was only optimistically echoed); excluded from persisted-row
    /// counting and removed/reconciled by turn lifecycle events.
    public var pending: Bool = false
    /// Reserved assistant-turn id this optimistic bubble belongs to; SSE
    /// `turn.queued`/`turn.started` reconcile the bubble via this tag.
    public var turnMessageId: String? = nil
}

/// Shared `@Observable @MainActor` state machine powering both macOS and iOS apps.
@Observable
@MainActor
public final class OmniSessionStore {
    public private(set) var platform: ClientPlatform
    public private(set) var client: OmniAPIClient

    public var mode: InteractionMode = .chat
    public var modelTierByMode: [InteractionMode: ModelTier] = [.chat: .local, .code: .cloudFast]
    public var localModelByMode: [InteractionMode: String] = [:]
    public var workspacePath: String = ""

    public private(set) var sessions: [OmniSession] = []
    public private(set) var activeSession: OmniSession?
    public private(set) var transcript: [TranscriptEntry] = []
    public private(set) var pendingApprovals: [ApprovalRequest] = []
    public private(set) var pendingForms: [FormRequest] = []
    /// MCP catalog mirrors of the Web workbench's `McpPanel`: Chat-mode
    /// registry tools plus Code-mode OpenCode servers, refreshed alongside
    /// health on SSE (re)connect and via `refreshMcpCatalog()`.
    public private(set) var chatMcpTools: [MCPToolSummary] = []
    public private(set) var opencodeMcpServers: [OpenCodeMCPServer] = []
    public private(set) var opencodeCommands: [OpenCodeCommandInfo] = []
    public private(set) var opencodeSkills: [OpenCodeSkillInfo] = []
    public private(set) var opencodeReferences: [OpenCodeReferenceInfo] = []
    public private(set) var chatSkills: [ChatWorkspaceSkillSummary] = []
    /// True while the OpenCode MCP server catalog is being (re)fetched —
    /// drives the Web `McpPanel` "加载 OpenCode MCP 服务器中..." parity state.
    public private(set) var isLoadingMcpServers = true
    public private(set) var health: OmniHealthStatus?
    public private(set) var connectionState: ConnectionState = .idle
    public private(set) var isRunning: Bool = false
    /// Turns accepted (HTTP 202) but still queued behind the active turn.
    /// While non-zero, `message.completed` must not clear `isRunning`.
    public private(set) var pendingTurns: Int = 0
    /// Live generation speed in tok/s while streaming (chars/4 heuristic,
    /// identical to the Web workbench's SSE reducer); 0 when idle.
    public private(set) var liveTps: Double = 0
    public var lastError: String?

    /// Streaming metrics backing `liveTps` (mirrors `omniStreamControl.metrics`).
    private var tpsStartMs: Double = 0
    private var tpsChars: Int = 0

    public var currentModelTier: ModelTier {
        get { modelTierByMode[mode] ?? (mode == .code ? .cloudFast : .local) }
        set { modelTierByMode[mode] = newValue }
    }

    public var availableLocalModels: [OmniHealthStatus.MlxModel] {
        health?.services.mlxModels ?? []
    }

    public var defaultLocalModelId: String? {
        // Both chat and code boot with the default (first "primary") model;
        // "fast" is only a lighter-weight picker option.
        let models = availableLocalModels
        return models.first(where: { $0.role == "primary" })?.id ?? models.first?.id
    }

    public var currentLocalModelId: String? {
        localModelByMode[mode] ?? defaultLocalModelId
    }

    public func setModelSelection(_ tier: ModelTier, localModelId: String? = nil) {
        currentModelTier = tier
        if tier == .local, let localModelId {
            localModelByMode[mode] = localModelId
        }
    }

    public var modeSessions: [OmniSession] {
        sessions.filter { $0.mode == mode }
    }

    private var sseTask: Task<Void, Never>?
    private var selectSeq: Int = 0
    /// Whether the SSE stream has already connected once in this `start()`
    /// cycle; used to distinguish a fresh connect from a reconnect.
    private var hasConnectedOnce = false

    public init(configuration: OmniServerConfiguration = .localDefault, platform: ClientPlatform) {
        self.platform = platform
        self.client = OmniAPIClient(config: configuration)
    }

    public func reconfigure(_ configuration: OmniServerConfiguration) {
        sseTask?.cancel()
        hasConnectedOnce = false
        self.client = OmniAPIClient(config: configuration)
        start()
    }

    public func start() {
        sseTask?.cancel()
        Task { await refreshAll() }

        let stream = client.sseStream().subscribe(sessionId: nil) { [weak self] state in
            Task { @MainActor in
                self?.handleConnectionState(state)
            }
        }

        sseTask = Task { [weak self] in
            do {
                for try await event in stream {
                    self?.handle(event)
                }
            } catch {
                self?.connectionState = .disconnected
                if let apiError = error as? OmniAPIError,
                   apiError.statusCode == 401 || apiError.statusCode == 403 {
                    self?.lastError = apiError.localizedDescription
                    self?.tryRecoverLocalAuth(after: apiError)
                }
            }
        }
    }

    private func handleConnectionState(_ state: ConnectionState) {
        connectionState = state
        guard state == .connected else { return }
        if hasConnectedOnce {
            // Reconnected after a drop: the SSE replay may be incomplete (or
            // empty, if the backend restarted and reset its event sequence).
            // Re-pull authoritative state so `isRunning`, approvals, forms and
            // the active transcript never wedge on stale client-side data.
            Task { await resyncAfterReconnect() }
        } else {
            hasConnectedOnce = true
            // First connect after launch: cheap health/session refresh, and a
            // chance to pick up a local auth token generated after launch.
            Task { await refreshAll() }
        }
    }

    /// Authoritative re-sync performed on every SSE reconnect.
    private func resyncAfterReconnect() async {
        await refreshAll()
        if let sid = activeSession?.id {
            await selectSession(sid)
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
            // Best-effort alongside the authoritative pulls: the MCP panel is
            // telemetry, a failed catalog fetch must not fail the resync.
            let ws = workspacePath.isEmpty ? nil : workspacePath
            async let mcpTools = client.listMCPTools()
            async let opencodeMcp = client.listOpenCodeMCP(workspacePath: ws)
            async let commands = client.listOpenCodeCommands(workspacePath: ws)
            async let skills = client.listOpenCodeSkills(workspacePath: ws)
            async let references = client.listOpenCodeReferences(workspacePath: ws)
            async let chatWorkspaceSkills = client.listChatWorkspaceSkills()
            self.sessions = try await list
            self.pendingApprovals = try await approvals
            self.health = try? await healthStatus
            self.chatMcpTools = (try? await mcpTools) ?? []
            self.opencodeMcpServers = (try? await opencodeMcp) ?? []
            self.opencodeCommands = (try? await commands) ?? []
            self.opencodeSkills = (try? await skills) ?? []
            self.opencodeReferences = (try? await references) ?? []
            self.chatSkills = (try? await chatWorkspaceSkills) ?? []
            self.isLoadingMcpServers = false
            if workspacePath.isEmpty, let ws = try? await client.listWorkspaces() {
                workspacePath = ws.defaultWorkspace
            }
        } catch {
            lastError = error.localizedDescription
            isLoadingMcpServers = false
            tryRecoverLocalAuth(after: error)
        }
    }

    /// Manual refresh backing the MCP panel's reload button (Web `McpPanel`
    /// parity). On failure the lists reset to empty, matching the Web panel.
    public func refreshMcpCatalog() async {
        isLoadingMcpServers = true
        let ws = workspacePath.isEmpty ? nil : workspacePath
        async let tools = client.listMCPTools()
        async let servers = client.listOpenCodeMCP(workspacePath: ws)
        async let commands = client.listOpenCodeCommands(workspacePath: ws)
        async let skills = client.listOpenCodeSkills(workspacePath: ws)
        async let references = client.listOpenCodeReferences(workspacePath: ws)
        async let chatWorkspaceSkills = client.listChatWorkspaceSkills()
        chatMcpTools = (try? await tools) ?? []
        opencodeMcpServers = (try? await servers) ?? []
        opencodeCommands = (try? await commands) ?? []
        opencodeSkills = (try? await skills) ?? []
        opencodeReferences = (try? await references) ?? []
        chatSkills = (try? await chatWorkspaceSkills) ?? []
        isLoadingMcpServers = false
    }

    public func refreshOpenCodeCatalog() async {
        let ws = workspacePath.isEmpty ? nil : workspacePath
        async let commands = client.listOpenCodeCommands(workspacePath: ws)
        async let skills = client.listOpenCodeSkills(workspacePath: ws)
        async let references = client.listOpenCodeReferences(workspacePath: ws)
        opencodeCommands = (try? await commands) ?? []
        opencodeSkills = (try? await skills) ?? []
        opencodeReferences = (try? await references) ?? []
    }

    public func activateSkill(id: String, resume: Bool = false) async {
        guard mode == .code else {
            lastError = "Skill 仅在 Code 模式下可用"
            return
        }
        let skill = opencodeSkills.first { $0.id == id || $0.name == id }
        let targetId = skill?.id ?? id
        do {
            let session: OmniSession
            if let existing = activeSession {
                session = existing
            } else {
                let created = try await client.createSession(
                    mode: .code,
                    title: String("[skill] \(skill?.name ?? targetId)".prefix(56)),
                    workspacePath: workspacePath.isEmpty ? nil : workspacePath,
                    modelTier: currentModelTier
                )
                activeSession = created
                upsertSession(created)
                session = created
            }
            if resume { isRunning = true }
            _ = try await client.activateSessionSkill(
                sessionId: session.id,
                id: targetId,
                resume: resume,
                platform: platform,
                modelTier: currentModelTier,
                localModelId: currentModelTier == .local ? currentLocalModelId : nil
            )
        } catch {
            if resume { isRunning = false }
            lastError = error.localizedDescription
        }
    }

    public func findOpenCodeFiles(query: String) async -> [OpenCodeFsEntry] {
        guard mode == .code else { return [] }
        let ws = workspacePath.isEmpty ? nil : workspacePath
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty {
            return (try? await client.listOpenCodeFiles(workspacePath: ws)) ?? []
        }
        return (try? await client.findOpenCodeFiles(query: trimmed, limit: 12, workspacePath: ws)) ?? []
    }

    public func readOpenCodeFile(path: String) async throws -> OpenCodeFileReadResult {
        let ws = workspacePath.isEmpty ? nil : workspacePath
        return try await client.readOpenCodeFile(path: path, workspacePath: ws)
    }

    /// Cold-start recovery: if the app launched before the agent server
    /// generated its Keychain token, the client was built with `authToken ==
    /// nil` and every request 401s for the whole process lifetime. When a 401
    /// arrives and the Keychain now has a token, rebuild the client (and the
    /// SSE stream) with it. No-op while the token is still missing, so this
    /// cannot loop.
    private func tryRecoverLocalAuth(after error: Error) {
        guard let apiError = error as? OmniAPIError, apiError.statusCode == 401 else { return }
        let currentToken = client.config.authToken
        guard currentToken == nil || currentToken?.isEmpty == true else { return }
        guard let freshToken = LocalAuthTokenStore.read(), !freshToken.isEmpty else { return }
        reconfigure(OmniServerConfiguration(baseURL: client.config.baseURL, authToken: freshToken))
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
        pendingTurns = 0
        lastError = nil
    }

    public func selectSession(_ sessionId: String) async {
        selectSeq += 1
        let currentSeq = selectSeq
        do {
            let (session, messages, activeStream, queuedTurns) = try await client.getSession(sessionId: sessionId)
            guard currentSeq == selectSeq else { return }
            activeSession = session
            mode = session.mode
            modelTierByMode[session.mode] = session.modelTier
            if session.mode == .code, let ws = session.workspacePath {
                workspacePath = ws
            }
            var mapped: [TranscriptEntry] = messages.map { message in
                let metadataTools: [TranscriptToolItem] = (message.metadata?.tools ?? []).map {
                    TranscriptToolItem(
                        callId: $0.callId,
                        toolName: $0.toolName,
                        status: TranscriptToolItem.ToolStatus(rawValue: $0.status.rawValue) ?? .success,
                        args: $0.args,
                        result: $0.result,
                        startedAt: $0.startedAt,
                        completedAt: $0.completedAt
                    )
                }
                let storedParts = message.metadata?.parts ?? []
                let parts = storedParts.isEmpty
                    ? self.legacyParts(
                        id: message.id,
                        content: message.content,
                        reasoning: message.metadata?.reasoning ?? "",
                        tools: metadataTools
                    )
                    : storedParts
                let reasoning = message.metadata?.reasoning
                    ?? parts.compactMap { $0.kind == .reasoning ? $0.text : nil }
                        .joined(separator: "\n\n")
                return TranscriptEntry(
                    id: message.id,
                    role: message.role,
                    mode: message.mode,
                    modelId: message.metadata?.modelId,
                    content: message.content,
                    reasoning: reasoning,
                    tools: storedParts.isEmpty ? metadataTools : self.tools(from: parts),
                    parts: parts,
                    finish: message.metadata?.finish,
                    interrupted: message.metadata?.interrupted ?? false,
                    diffs: message.metadata?.diffs ?? [],
                    streaming: false,
                    error: message.metadata?.error?.message,
                    createdAt: message.createdAt
                )
            }
            if let live = activeStream, !mapped.contains(where: { $0.id == live.messageId }) {
                let liveTools: [TranscriptToolItem] = live.tools.map {
                    TranscriptToolItem(
                        callId: $0.callId,
                        toolName: $0.toolName,
                        status: TranscriptToolItem.ToolStatus(rawValue: $0.status.rawValue) ?? .running,
                        args: $0.args,
                        result: $0.result,
                        startedAt: $0.startedAt,
                        completedAt: $0.completedAt
                    )
                }
                mapped.append(
                    TranscriptEntry(
                        id: live.messageId,
                        role: .assistant,
                        mode: live.engine == .opencode ? .code : .chat,
                        modelId: live.modelId,
                        content: live.content,
                        reasoning: live.reasoning,
                        tools: liveTools,
                        parts: live.parts.isEmpty
                            ? self.legacyParts(
                                id: live.messageId,
                                content: live.content,
                                reasoning: live.reasoning,
                                tools: liveTools
                            )
                            : live.parts,
                        diffs: live.diffs,
                        streaming: true,
                        error: nil,
                        createdAt: live.startedAt
                    )
                )
            }
            // Turns still queued behind the active one have no DB row yet:
            // rebuild their optimistic bubbles so a refresh/reconnect does not
            // swallow the user's question, and keep the session running.
            let queued = queuedTurns ?? []
            for turn in queued {
                mapped.append(
                    TranscriptEntry(
                        id: "queued-\(turn.messageId)",
                        role: .user,
                        mode: session.mode,
                        modelId: nil,
                        content: turn.content,
                        reasoning: "",
                        tools: [],
                        diffs: [],
                        streaming: false,
                        error: nil,
                        createdAt: turn.enqueuedAt,
                        pending: true,
                        turnMessageId: turn.messageId
                    )
                )
            }
            transcript = mapped
            pendingTurns = queued.count
            isRunning = activeStream != nil || !queued.isEmpty
            // Reconnection can miss `form.requested` events that are no longer
            // in the SSE replay ring; pull the authoritative pending list.
            if let forms = try? await client.listForms(sessionId: sessionId),
               currentSeq == selectSeq {
                pendingForms = forms
            }
        } catch {
            guard currentSeq == selectSeq else { return }
            lastError = error.localizedDescription
        }
    }

    public func sendPrompt(
        _ rawText: String,
        context: PromptContext? = nil,
        attachments: [ChatAttachment]? = nil
    ) async {
        var content = rawText.trimmingCharacters(in: .whitespacesAndNewlines)
        let outgoingAttachments = (attachments ?? []).isEmpty ? nil : attachments
        guard !content.isEmpty || outgoingAttachments != nil else { return }
        if content.isEmpty, outgoingAttachments != nil {
            // Same contract as the Web composer: an attachment-only turn still
            // needs a textual prompt for the transcript.
            content = "请查看附件。"
        }
        lastError = nil
        let optimisticId = "user-\(UUID().uuidString)"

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
                    id: optimisticId,
                    role: .user,
                    mode: session.mode,
                    modelId: nil,
                    content: content,
                    reasoning: "",
                    tools: [],
                    diffs: [],
                    streaming: false,
                    error: nil,
                    createdAt: ISO8601DateFormatter().string(from: Date()),
                    pending: true
                )
            )

            isRunning = true
            let messageId: String
            if session.mode == .code,
               content.hasPrefix("/"),
               let spaceOrEnd = Optional(content.dropFirst()),
               let cmdToken = spaceOrEnd.split(maxSplits: 1, whereSeparator: { $0.isWhitespace }).first,
               opencodeCommands.contains(where: { $0.name == String(cmdToken) })
            {
                let cmdName = String(cmdToken)
                let remainder = spaceOrEnd.dropFirst(cmdName.count).trimmingCharacters(in: .whitespacesAndNewlines)
                let cmdRes = try await client.runSessionCommand(
                    sessionId: session.id,
                    name: cmdName,
                    text: remainder,
                    platform: platform,
                    modelTier: currentModelTier,
                    localModelId: currentModelTier == .local ? currentLocalModelId : nil
                )
                messageId = cmdRes.messageId
            } else {
                messageId = try await client.sendMessage(
                    sessionId: session.id,
                    content: content,
                    platform: platform,
                    modelTier: currentModelTier,
                    localModelId: currentModelTier == .local ? currentLocalModelId : nil,
                    context: context,
                    attachments: outgoingAttachments
                )
            }
            // Tag the optimistic bubble with the turn's reserved id so SSE
            // turn.queued/turn.started/turn.queue.cleared events can reconcile
            // it. If the queued echo already raced the HTTP response, drop the
            // local duplicate instead.
            if transcript.contains(where: { $0.id == "queued-\(messageId)" }) {
                transcript.removeAll { $0.id == optimisticId }
            } else if let idx = transcript.firstIndex(where: { $0.id == optimisticId }) {
                transcript[idx].turnMessageId = messageId
            }
        } catch {
            // The server never accepted this turn; roll back the optimistic
            // bubble so the transcript matches the persisted history.
            transcript.removeAll { $0.id == optimisticId }
            isRunning = false
            lastError = error.localizedDescription
        }
    }

    public func abortGeneration() async {
        isRunning = false
        liveTps = 0
        tpsStartMs = 0
        tpsChars = 0
        // A stop also drops every queued turn server-side; turn.queue.cleared
        // removes their optimistic bubbles.
        pendingTurns = 0
        for idx in transcript.indices where transcript[idx].streaming {
            transcript[idx].streaming = false
            transcript[idx].interrupted = true
            transcript[idx].tools = transcript[idx].tools.map { tool in
                guard tool.status == .running else { return tool }
                return TranscriptToolItem(
                    callId: tool.callId,
                    toolName: tool.toolName,
                    status: .error,
                    args: tool.args,
                    result: tool.result,
                    startedAt: tool.startedAt,
                    completedAt: tool.completedAt
                )
            }
            transcript[idx].parts = finalizeRunningParts(
                transcript[idx].parts,
                reason: "用户已中断，未收到工具结果"
            )
        }
        if let sid = activeSession?.id {
            try? await client.abortSession(sessionId: sid)
        }
    }

    public func replyApproval(_ approvalId: String, decision: ApprovalDecision) async {
        do {
            _ = try await replyApprovalChecked(approvalId, decision: decision)
        } catch {
            lastError = error.localizedDescription
        }
    }

    /// Throwing variant used by callers that must observe success/failure —
    /// notably the iOS notification action handler, which retries and keeps
    /// an outbox entry until the server actually records the decision.
    @discardableResult
    public func replyApprovalChecked(
        _ approvalId: String,
        decision: ApprovalDecision
    ) async throws -> ApprovalRequest? {
        let approval = try await client.submitApproval(
            approvalId: approvalId,
            decision: decision,
            platform: platform
        )
        pendingApprovals.removeAll { $0.id == approvalId }
        return approval
    }

    /// Submits answers to an OpenCode question form. A throw leaves the form
    /// pending so the user can retry.
    public func replyForm(_ formId: String, answer: [String: FormAnswerValue]) async throws {
        guard let sessionId = activeSession?.id else { return }
        try await client.replyForm(sessionId: sessionId, formId: formId, answer: answer)
        pendingForms.removeAll { $0.id == formId }
    }

    public func cancelForm(_ formId: String) async {
        guard let sessionId = activeSession?.id else { return }
        do {
            try await client.cancelForm(sessionId: sessionId, formId: formId)
            pendingForms.removeAll { $0.id == formId }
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
            ($0.role == .user && !$0.pending) || ($0.role == .assistant && $0.error == nil)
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
        // Mirrors the Web workbench: the affordance is disabled while a
        // turn is generating (the WebView keeps the button visible).
        guard !isRunning else { return }
        guard transcript.indices.contains(index), transcript[index].role == .assistant else { return }
        guard let userIndex = transcript.prefix(index).lastIndex(where: { $0.role == .user }) else { return }
        let prompt = transcript[userIndex].content
        let persistedBefore = transcript.prefix(userIndex).filter {
            ($0.role == .user && !$0.pending) || ($0.role == .assistant && $0.error == nil)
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
            ($0.role == .user && !$0.pending) || ($0.role == .assistant && $0.error == nil)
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

    /// Flattened text shown by content-only views (e.g. macOS LauncherView) while a
    /// message is still streaming. `message.completed` later replaces this with the
    /// authoritative content.
    private func streamingContent(from parts: [TranscriptPart]) -> String {
        parts.compactMap { part -> String? in
            guard part.kind == .text, let text = part.text, !text.isEmpty else { return nil }
            return text
        }
        .joined(separator: "\n\n")
    }

    private func tools(from parts: [TranscriptPart]) -> [TranscriptToolItem] {
        parts.compactMap { part in
            guard part.kind == .tool,
                  let callId = part.callId,
                  let toolName = part.toolName else { return nil }
            let status: TranscriptToolItem.ToolStatus
            switch part.status {
            case .error: status = .error
            case .running: status = .running
            case .success: status = .success
            case .none: status = part.completedAt == nil ? .running : .success
            }
            return TranscriptToolItem(
                callId: callId,
                toolName: toolName,
                status: status,
                args: part.args,
                result: part.result,
                startedAt: part.startedAt,
                completedAt: part.completedAt
            )
        }
    }

    private func legacyParts(
        id: String,
        content: String,
        reasoning: String,
        tools: [TranscriptToolItem]
    ) -> [TranscriptPart] {
        var parts: [TranscriptPart] = []
        if !reasoning.isEmpty {
            parts.append(
                TranscriptPart(kind: .reasoning, partId: "\(id):reasoning", text: reasoning)
            )
        }
        for tool in tools {
            parts.append(
                TranscriptPart(
                    kind: .tool,
                    partId: tool.callId,
                    callId: tool.callId,
                    toolName: tool.toolName,
                    args: tool.args ?? [:],
                    status: ToolPartStatus(rawValue: tool.status.rawValue) ?? .running,
                    result: tool.result,
                    startedAt: tool.startedAt ?? "",
                    completedAt: tool.completedAt
                )
            )
        }
        if !content.isEmpty {
            parts.append(TranscriptPart(kind: .text, partId: "\(id):content", text: content))
        }
        return parts
    }

    private func upsertPart(_ parts: [TranscriptPart], part: TranscriptPart) -> [TranscriptPart] {
        var next = parts
        if let index = next.firstIndex(where: { $0.partId == part.partId }) {
            next[index] = part
        } else {
            next.append(part)
        }
        return next
    }

    private func appendPartDelta(
        _ parts: [TranscriptPart],
        partId: String,
        kind: String,
        delta: String
    ) -> [TranscriptPart] {
        var next = parts
        if let index = next.firstIndex(where: { $0.partId == partId }) {
            let existing = next[index]
            let text = (existing.text ?? "") + delta
            next[index] = TranscriptPart(
                kind: existing.kind,
                partId: existing.partId,
                text: text,
                callId: existing.callId,
                toolName: existing.toolName,
                args: existing.args,
                status: existing.status,
                result: existing.result,
                startedAt: existing.startedAt,
                completedAt: existing.completedAt
            )
        } else {
            next.append(
                TranscriptPart(
                    kind: kind == "reasoning" ? .reasoning : .text,
                    partId: partId,
                    text: delta
                )
            )
        }
        return next
    }

    @discardableResult
    private func ensureAssistantEntry(_ messageId: String) -> Int {
        if let index = transcript.firstIndex(where: { $0.id == messageId }) {
            return index
        }
        transcript.append(
            TranscriptEntry(
                id: messageId,
                role: .assistant,
                mode: mode,
                modelId: nil,
                content: "",
                reasoning: "",
                tools: [],
                diffs: [],
                streaming: true,
                error: nil,
                createdAt: ISO8601DateFormatter().string(from: Date())
            )
        )
        return transcript.count - 1
    }

    private func finalizeRunningParts(
        _ parts: [TranscriptPart],
        reason: String
    ) -> [TranscriptPart] {
        let completedAt = ISO8601DateFormatter().string(from: Date())
        return parts.map { part in
            guard part.kind == .tool, part.status == .running else { return part }
            return TranscriptPart(
                kind: part.kind,
                partId: part.partId,
                text: part.text,
                callId: part.callId,
                toolName: part.toolName,
                args: part.args,
                status: .error,
                result: part.result ?? .string(reason),
                startedAt: part.startedAt,
                completedAt: completedAt
            )
        }
    }

    private func lastAssistantIndex() -> Int? {
        transcript.lastIndex(where: { $0.role == .assistant })
    }

    private func upsertSession(_ session: OmniSession) {
        if let idx = sessions.firstIndex(where: { $0.id == session.id }) {
            sessions[idx] = session
        } else {
            sessions.insert(session, at: 0)
        }
    }

    /// Adopts `session` as the active session without a server round-trip
    /// (SwiftUI previews and tests).
    public func adoptSession(_ session: OmniSession) {
        activeSession = session
        mode = session.mode
    }

    /// Live tok/s heuristic — identical to the Web's `omni-sse-reducer`:
    /// accumulate streamed UTF-16 chars, estimate 4 chars/token, keep a
    /// floor of 0.15s so the first delta doesn't spike to infinity.
    private func updateLiveTps(delta: String) {
        let nowMs = Date.now.timeIntervalSince1970 * 1000
        if tpsStartMs == 0 {
            tpsStartMs = nowMs
        }
        tpsChars += delta.utf16.count
        let elapsedSeconds = max(0.15, (nowMs - tpsStartMs) / 1000)
        liveTps = ((Double(tpsChars) / 4 / elapsedSeconds) * 10).rounded() / 10
    }

    /// Applies a decoded SSE event to the store. Internal so the package's
    /// tests can drive the reducer deterministically without a live stream.
    func handle(_ event: OmniSSEEvent) {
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

        case .formRequested(_, let form):
            guard form.sessionId == activeSession?.id else { return }
            if !pendingForms.contains(where: { $0.id == form.id }) {
                pendingForms.append(form)
            }

        case .formResolved(_, let formId, _):
            pendingForms.removeAll { $0.id == formId }

        case .messageStarted(let sessionId, let messageId, _, let modelId):
            guard sessionId == activeSession?.id else { return }
            isRunning = true
            tpsStartMs = 0
            tpsChars = 0
            liveTps = 0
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
            // The active turn's user message was persisted just before the
            // engine turn started; its optimistic bubble is no longer pending.
            for idx in transcript.indices
            where transcript[idx].turnMessageId == messageId && transcript[idx].pending {
                transcript[idx].pending = false
            }

        case .messagePartStarted(let sessionId, let messageId, let part),
             .messagePartUpdated(let sessionId, let messageId, let part):
            guard sessionId == activeSession?.id else { return }
            isRunning = true
            let idx = ensureAssistantEntry(messageId)
            transcript[idx].parts = upsertPart(transcript[idx].parts, part: part)
            if part.kind == .tool {
                transcript[idx].tools = tools(from: transcript[idx].parts)
            } else {
                transcript[idx].content = streamingContent(from: transcript[idx].parts)
            }
            transcript[idx].streaming = true

        case .messagePartDelta(let sessionId, let messageId, let partId, let kind, let delta):
            guard sessionId == activeSession?.id else { return }
            isRunning = true
            let idx = ensureAssistantEntry(messageId)
            transcript[idx].parts = appendPartDelta(
                transcript[idx].parts,
                partId: partId,
                kind: kind,
                delta: delta
            )
            transcript[idx].content = streamingContent(from: transcript[idx].parts)
            transcript[idx].streaming = true
            updateLiveTps(delta: delta)

        case let .messageCompleted(
            sessionId,
            messageId,
            content,
            _,
            modelId,
            usage,
            reasoning,
            parts,
            finish,
            errorMessage,
            interrupted
        ):
            guard sessionId == activeSession?.id else { return }
            // Queued turns may still be waiting behind this one; only the
            // last turn clears the running state.
            isRunning = pendingTurns > 0
            liveTps = 0
            tpsStartMs = 0
            tpsChars = 0
            let authoritativeTools = parts.map { self.tools(from: $0) }
            let authoritativeReasoning = parts?
                .compactMap { $0.kind == .reasoning ? $0.text : nil }
                .joined(separator: "\n\n")
            if let idx = transcript.firstIndex(where: { $0.id == messageId }) {
                transcript[idx].content = content
                if let modelId { transcript[idx].modelId = modelId }
                if let reasoning, !reasoning.isEmpty {
                    transcript[idx].reasoning = reasoning
                } else if let authoritativeReasoning, !authoritativeReasoning.isEmpty {
                    transcript[idx].reasoning = authoritativeReasoning
                }
                if let parts {
                    transcript[idx].parts = parts
                    transcript[idx].tools = authoritativeTools ?? transcript[idx].tools
                }
                transcript[idx].streaming = false
                transcript[idx].finish = finish
                transcript[idx].interrupted = interrupted ?? false
                transcript[idx].completedAt = ISO8601DateFormatter().string(from: Date())
                transcript[idx].usage = usage
                if let errorMessage { transcript[idx].error = errorMessage }
            } else {
                transcript.append(
                    TranscriptEntry(
                        id: messageId,
                        role: .assistant,
                        mode: mode,
                        modelId: modelId,
                        content: content,
                        reasoning: reasoning ?? authoritativeReasoning ?? "",
                        tools: authoritativeTools ?? [],
                        parts: parts
                            ?? legacyParts(
                                id: messageId,
                                content: content,
                                reasoning: reasoning ?? "",
                                tools: []
                            ),
                        finish: finish,
                        interrupted: interrupted ?? false,
                        diffs: [],
                        streaming: false,
                        error: errorMessage,
                        createdAt: ISO8601DateFormatter().string(from: Date()),
                        completedAt: ISO8601DateFormatter().string(from: Date()),
                        usage: usage
                    )
                )
            }

        case .codeDiff(let sessionId, let diff):
            guard sessionId == activeSession?.id else { return }
            let target = diff.messageId.flatMap { id in
                transcript.firstIndex(where: { $0.id == id })
            } ?? lastAssistantIndex()
            if let target {
                if !transcript[target].diffs.contains(where: { $0.filePath == diff.filePath }) {
                    transcript[target].diffs.append(diff)
                }
            }

        case .turnQueued(let sessionId, let messageId, let content, _, let position):
            guard sessionId == activeSession?.id else { return }
            pendingTurns = position
            isRunning = true
            // The sending client already tagged its optimistic bubble with the
            // turn id from the 202 response; only other clients need one.
            if transcript.contains(where: { $0.turnMessageId == messageId }) { return }
            transcript.append(
                TranscriptEntry(
                    id: "queued-\(messageId)",
                    role: .user,
                    mode: mode,
                    modelId: nil,
                    content: content,
                    reasoning: "",
                    tools: [],
                    diffs: [],
                    streaming: false,
                    error: nil,
                    createdAt: ISO8601DateFormatter().string(from: Date()),
                    pending: true,
                    turnMessageId: messageId
                )
            )

        case .turnStarted(let sessionId, let messageId, let remaining):
            guard sessionId == activeSession?.id else { return }
            pendingTurns = remaining
            // The queued turn is executing now (its user message was just
            // persisted), so the session stays busy even though the previous
            // turn completed.
            isRunning = true
            for idx in transcript.indices
            where transcript[idx].turnMessageId == messageId && transcript[idx].pending {
                transcript[idx].pending = false
            }

        case .turnQueueCleared(let sessionId, let droppedCount):
            guard sessionId == activeSession?.id else { return }
            pendingTurns = 0
            // Drop the queued turns' optimistic bubbles from the tail: their
            // user messages were never persisted, so no server snapshot can
            // ever reconcile them.
            var dropped = 0
            while dropped < droppedCount,
                  let last = transcript.last,
                  last.role == .user,
                  last.pending {
                transcript.removeLast()
                dropped += 1
            }

        case .error(let sessionId, _, let message, _):
            guard sessionId == activeSession?.id else { return }
            isRunning = pendingTurns > 0
            lastError = message
            if let idx = lastAssistantIndex(), transcript[idx].streaming {
                transcript[idx].streaming = false
                transcript[idx].error = message
                transcript[idx].tools = transcript[idx].tools.map { tool in
                    guard tool.status == .running else { return tool }
                    return TranscriptToolItem(
                        callId: tool.callId,
                        toolName: tool.toolName,
                        status: .error,
                        args: tool.args,
                        result: tool.result,
                        startedAt: tool.startedAt,
                        completedAt: tool.completedAt
                    )
                }
                transcript[idx].parts = finalizeRunningParts(
                    transcript[idx].parts,
                    reason: "工具执行未完成（回合异常结束）"
                )
            }

        case .heartbeat, .unknown:
            break
        }
    }
}
