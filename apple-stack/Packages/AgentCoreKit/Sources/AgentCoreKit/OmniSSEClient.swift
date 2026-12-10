import Foundation

/// Swift 6 Strict-Concurrency SSE frame parser and auto-reconnecting stream.
public struct OmniSSEStream: Sendable {
    /// Hard cap on a single SSE line (4 MB) to prevent unbounded memory growth
    /// from malformed or adversarial streams missing newline delimiters.
    public static let maxLineBytes = 4 * 1024 * 1024

    private let config: OmniServerConfiguration
    private let session: URLSession

    public init(config: OmniServerConfiguration, session: URLSession = .shared) {
        self.config = config
        self.session = session
    }

    public func subscribe(
        sessionId: String? = nil,
        onStateChange: (@Sendable (ConnectionState) -> Void)? = nil
    ) -> AsyncThrowingStream<OmniSSEEvent, Error> {
        let config = self.config
        let session = self.session

        return AsyncThrowingStream { continuation in
            let task = Task {
                var lastEventId: String?
                var retryDelaySeconds: Double = 1.0
                var lastAttemptFailed = false

                while !Task.isCancelled {
                    // A failed connection attempt means the server was
                    // unreachable — it may have restarted and reset its event
                    // sequence. Continuing to send the old (large)
                    // Last-Event-ID would make the replay come back empty and
                    // silently skip everything the server re-emits, so drop
                    // the cursor and let the store re-sync via HTTP instead.
                    if lastAttemptFailed {
                        lastEventId = nil
                        lastAttemptFailed = false
                    }

                    onStateChange?(lastEventId == nil ? .connecting : .reconnecting)

                    let path = sessionId.map { "api/mastra/matrix/sessions/\($0)/events" } ?? "api/mastra/matrix/events"
                    let url = config.baseURL.appendingPathComponent(path)
                    var request = URLRequest(url: url)
                    request.httpMethod = "GET"
                    request.setValue("text/event-stream", forHTTPHeaderField: "Accept")
                    request.setValue("no-cache", forHTTPHeaderField: "Cache-Control")
                    request.timeoutInterval = 3600
                    if let token = config.authToken, !token.isEmpty {
                        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
                    }
                    if let lastEventId {
                        request.setValue(lastEventId, forHTTPHeaderField: "Last-Event-ID")
                    }

                    do {
                        let (bytes, response) = try await session.bytes(for: request)
                        guard let http = response as? HTTPURLResponse else {
                            lastAttemptFailed = true
                            throw URLError(.badServerResponse)
                        }
                        if http.statusCode == 401 || http.statusCode == 403 {
                            onStateChange?(.disconnected)
                            continuation.finish(throwing: OmniAPIError(statusCode: http.statusCode))
                            return
                        }
                        guard (200..<300).contains(http.statusCode) else {
                            lastAttemptFailed = true
                            throw OmniAPIError(statusCode: http.statusCode)
                        }

                        onStateChange?(.connected)
                        retryDelaySeconds = 1.0

                        var currentId: String?
                        var dataLines: [String] = []
                        var lineBuffer: [UInt8] = []
                        lineBuffer.reserveCapacity(1024)

                        // Note: Foundation's `bytes.lines` strips blank lines, which breaks SSE framing (`\n\n`).
                        // Read raw bytes and split on `\n` (0x0A) so empty delimiter lines are preserved accurately.
                        for try await byte in bytes {
                            if Task.isCancelled { break }
                            if byte == 0x0A { // '\n'
                                if lineBuffer.last == 0x0D { // strip trailing '\r'
                                    lineBuffer.removeLast()
                                }
                                let line = String(decoding: lineBuffer, as: UTF8.self)
                                lineBuffer.removeAll(keepingCapacity: true)

                                if line.isEmpty {
                                    if !dataLines.isEmpty {
                                        let rawJSON = dataLines.joined(separator: "\n")
                                        if let id = currentId { lastEventId = id }
                                        if let event = Self.decodeEvent(from: rawJSON) {
                                            continuation.yield(event)
                                        }
                                        dataLines.removeAll(keepingCapacity: true)
                                        currentId = nil
                                    }
                                    continue
                                }
                                if line.hasPrefix(":") { continue }
                                if line.hasPrefix("id:") {
                                    currentId = String(line.dropFirst(3)).trimmingCharacters(in: .whitespaces)
                                } else if line.hasPrefix("data:") {
                                    let payload = String(line.dropFirst(5)).trimmingCharacters(in: .whitespaces)
                                    dataLines.append(payload)
                                }
                            } else {
                                if lineBuffer.count >= Self.maxLineBytes {
                                    lineBuffer.removeAll(keepingCapacity: false)
                                    throw URLError(.dataLengthExceedsMaximum)
                                }
                                lineBuffer.append(byte)
                            }
                        }
                    } catch {
                        if Task.isCancelled { break }
                        lastAttemptFailed = true
                    }

                    onStateChange?(.reconnecting)
                    let sleepNs = UInt64(retryDelaySeconds * 1_000_000_000)
                    try? await Task.sleep(nanoseconds: sleepNs)
                    retryDelaySeconds = min(retryDelaySeconds * 2.0, 15.0)
                }

                onStateChange?(.disconnected)
                continuation.finish()
            }

            continuation.onTermination = { _ in
                task.cancel()
            }
        }
    }

    /// Decodes a single JSON SSE envelope emitted by `agent-server`.
    public static func decodeEvent(from jsonString: String) -> OmniSSEEvent? {
        guard let data = jsonString.data(using: .utf8) else { return nil }
        let decoder = JSONDecoder()

        struct Envelope: Decodable {
            let type: String
            let sessionId: String
            let timestamp: String
        }
        guard let env = try? decoder.decode(Envelope.self, from: data) else { return nil }

        switch env.type {
        case "heartbeat":
            return .heartbeat(sessionId: env.sessionId, timestamp: env.timestamp)

        case "session.updated":
            struct P: Decodable { struct Body: Decodable { let session: OmniSession }; let payload: Body }
            guard let parsed = try? decoder.decode(P.self, from: data) else { return nil }
            return .sessionUpdated(session: parsed.payload.session)

        case "message.started":
            struct P: Decodable {
                struct Body: Decodable { let messageId: String; let engine: EngineKind; let modelId: String? }
                let payload: Body
            }
            guard let parsed = try? decoder.decode(P.self, from: data) else { return nil }
            return .messageStarted(
                sessionId: env.sessionId,
                messageId: parsed.payload.messageId,
                engine: parsed.payload.engine,
                modelId: parsed.payload.modelId
            )

        case "message.part.started", "message.part.updated":
            struct P: Decodable {
                struct Body: Decodable {
                    let messageId: String
                    let part: TranscriptPart
                }
                let payload: Body
            }
            guard let parsed = try? decoder.decode(P.self, from: data) else { return nil }
            if env.type == "message.part.started" {
                return .messagePartStarted(
                    sessionId: env.sessionId,
                    messageId: parsed.payload.messageId,
                    part: parsed.payload.part
                )
            }
            return .messagePartUpdated(
                sessionId: env.sessionId,
                messageId: parsed.payload.messageId,
                part: parsed.payload.part
            )

        case "message.part.delta":
            struct P: Decodable {
                struct Body: Decodable {
                    let messageId: String
                    let partId: String
                    let kind: String
                    let delta: String
                }
                let payload: Body
            }
            guard let parsed = try? decoder.decode(P.self, from: data) else { return nil }
            return .messagePartDelta(
                sessionId: env.sessionId,
                messageId: parsed.payload.messageId,
                partId: parsed.payload.partId,
                kind: parsed.payload.kind,
                delta: parsed.payload.delta
            )

        case "message.completed":
            struct P: Decodable {
                struct Body: Decodable {
                    struct Failure: Decodable { let type: String?; let message: String? }
                    let messageId: String
                    let content: String
                    let engine: EngineKind
                    let modelId: String?
                    let usage: TokenUsage?
                    let reasoning: String?
                    let parts: [TranscriptPart]?
                    let finish: String?
                    let error: Failure?
                    let interrupted: Bool?
                }
                let payload: Body
            }
            guard let parsed = try? decoder.decode(P.self, from: data) else { return nil }
            return .messageCompleted(
                sessionId: env.sessionId,
                messageId: parsed.payload.messageId,
                content: parsed.payload.content,
                engine: parsed.payload.engine,
                modelId: parsed.payload.modelId,
                usage: parsed.payload.usage,
                reasoning: parsed.payload.reasoning,
                parts: parsed.payload.parts,
                finish: parsed.payload.finish,
                errorMessage: parsed.payload.error?.message,
                interrupted: parsed.payload.interrupted
            )

        case "code.diff":
            struct P: Decodable { let payload: CodeDiffPayload }
            guard let parsed = try? decoder.decode(P.self, from: data) else { return nil }
            return .codeDiff(sessionId: env.sessionId, diff: parsed.payload)

        case "approval.requested", "approval.required":
            struct P: Decodable { struct Body: Decodable { let request: ApprovalRequest }; let payload: Body }
            guard let parsed = try? decoder.decode(P.self, from: data) else { return nil }
            return .approvalRequired(sessionId: env.sessionId, request: parsed.payload.request)

        case "approval.resolved":
            struct P: Decodable {
                struct Body: Decodable {
                    let request: ApprovalRequest?
                    let approvalId: String?
                    let status: ApprovalStatus?
                }
                let payload: Body
            }
            guard let parsed = try? decoder.decode(P.self, from: data) else { return nil }
            if let request = parsed.payload.request {
                return .approvalResolved(
                    sessionId: env.sessionId,
                    approvalId: request.id,
                    status: request.status
                )
            }
            if let approvalId = parsed.payload.approvalId, let status = parsed.payload.status {
                return .approvalResolved(
                    sessionId: env.sessionId,
                    approvalId: approvalId,
                    status: status
                )
            }
            return nil

        case "form.requested":
            struct P: Decodable { struct Body: Decodable { let form: FormRequest }; let payload: Body }
            guard let parsed = try? decoder.decode(P.self, from: data) else { return nil }
            return .formRequested(sessionId: env.sessionId, form: parsed.payload.form)

        case "form.resolved":
            struct P: Decodable {
                struct Body: Decodable { let formId: String; let status: String }
                let payload: Body
            }
            guard let parsed = try? decoder.decode(P.self, from: data) else { return nil }
            return .formResolved(
                sessionId: env.sessionId,
                formId: parsed.payload.formId,
                status: parsed.payload.status
            )

        case "turn.queued":
            struct P: Decodable { let payload: TurnQueuedPayload }
            guard let parsed = try? decoder.decode(P.self, from: data) else { return nil }
            return .turnQueued(
                sessionId: env.sessionId,
                messageId: parsed.payload.messageId,
                content: parsed.payload.content,
                platform: parsed.payload.platform.rawValue,
                position: parsed.payload.position
            )

        case "turn.started":
            struct P: Decodable { let payload: TurnStartedPayload }
            guard let parsed = try? decoder.decode(P.self, from: data) else { return nil }
            return .turnStarted(
                sessionId: env.sessionId,
                messageId: parsed.payload.messageId,
                remaining: parsed.payload.remaining
            )

        case "turn.queue.cleared":
            struct P: Decodable { let payload: TurnQueueClearedPayload }
            guard let parsed = try? decoder.decode(P.self, from: data) else { return nil }
            return .turnQueueCleared(
                sessionId: env.sessionId,
                droppedCount: parsed.payload.droppedCount
            )

        case "error":
            struct P: Decodable {
                struct Body: Decodable { let code: String; let message: String; let recoverable: Bool }
                let payload: Body
            }
            guard let parsed = try? decoder.decode(P.self, from: data) else { return nil }
            return .error(
                sessionId: env.sessionId,
                code: parsed.payload.code,
                message: parsed.payload.message,
                recoverable: parsed.payload.recoverable
            )

        default:
            return .unknown(type: env.type)
        }
    }
}
