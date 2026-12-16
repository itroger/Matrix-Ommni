import Foundation

extension OmniSessionStore {
    private func streamingContent(from parts: [TranscriptPart]) -> String {
        parts.compactMap { part -> String? in
            guard part.kind == .text, let text = part.text, !text.isEmpty else { return nil }
            return text
        }
        .joined(separator: "\n\n")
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
                diffs: [],
                streaming: true,
                error: nil,
                createdAt: ISO8601.nowString()
            )
        )
        return transcript.count - 1
    }

    func finalizeRunningParts(
        _ parts: [TranscriptPart],
        reason: String
    ) -> [TranscriptPart] {
        let completedAt = ISO8601.nowString()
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

    func upsertSession(_ session: Session) {
        if let idx = sessions.firstIndex(where: { $0.id == session.id }) {
            sessions[idx] = session
        } else {
            sessions.insert(session, at: 0)
        }
    }

    /// Adopts `session` as the active session without a server round-trip
    /// (SwiftUI previews and tests).
    public func adoptSession(_ session: Session) {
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

        case .messageStarted(let sessionId, let messageId, let engine, let modelId, let turnMode):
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
                        mode: turnMode ?? (engine == .opencode ? .code : .chat),
                        modelId: modelId,
                        content: "",
                        diffs: [],
                        streaming: true,
                        error: nil,
                        createdAt: ISO8601.nowString()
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
            if part.kind != .tool {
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
            _,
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
            if let idx = transcript.firstIndex(where: { $0.id == messageId }) {
                transcript[idx].content = content
                if let modelId { transcript[idx].modelId = modelId }
                if let parts {
                    transcript[idx].parts = parts
                }
                transcript[idx].streaming = false
                transcript[idx].finish = finish
                transcript[idx].interrupted = interrupted ?? false
                transcript[idx].completedAt = ISO8601.nowString()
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
                        parts: parts ?? [],
                        finish: finish,
                        interrupted: interrupted ?? false,
                        diffs: [],
                        streaming: false,
                        error: errorMessage,
                        createdAt: ISO8601.nowString(),
                        completedAt: ISO8601.nowString(),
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
                    diffs: [],
                    streaming: false,
                    error: nil,
                    createdAt: ISO8601.nowString(),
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

        case .turnQueueCancelled(let sessionId, let messageId, let remaining):
            guard sessionId == activeSession?.id else { return }
            pendingTurns = remaining ?? max(0, pendingTurns - 1)
            transcript.removeAll {
                $0.role == .user && $0.pending && $0.turnMessageId == messageId
            }

        case .error(let sessionId, _, let message, _):
            guard sessionId == activeSession?.id else { return }
            isRunning = pendingTurns > 0
            lastError = message
            if let idx = lastAssistantIndex(), transcript[idx].streaming {
                transcript[idx].streaming = false
                transcript[idx].error = message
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
