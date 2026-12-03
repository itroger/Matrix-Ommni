import Foundation

/// Minimal generic JSON value used to summarize arbitrary tool arguments
/// without losing strongly-typed SSE envelope fields.
private enum SSEJSONValue: Decodable, Sendable {
    case string(String)
    case number(Double)
    case bool(Bool)
    case object([String: SSEJSONValue])
    case array([SSEJSONValue])
    case null

    init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if container.decodeNil() {
            self = .null
        } else if let value = try? container.decode(Bool.self) {
            self = .bool(value)
        } else if let value = try? container.decode(Double.self) {
            self = .number(value)
        } else if let value = try? container.decode(String.self) {
            self = .string(value)
        } else if let value = try? container.decode([SSEJSONValue].self) {
            self = .array(value)
        } else if let value = try? container.decode([String: SSEJSONValue].self) {
            self = .object(value)
        } else {
            throw DecodingError.dataCorruptedError(
                in: container,
                debugDescription: "Unsupported JSON value"
            )
        }
    }

    var compactDescription: String {
        switch self {
        case .string(let value):
            let trimmed = value.replacingOccurrences(of: "\n", with: " ")
            if trimmed.count > 60 {
                return "\"\(trimmed.prefix(57))…\""
            }
            return "\"\(trimmed)\""
        case .number(let value):
            if value.rounded() == value,
               value >= Double(Int.min),
               value <= Double(Int.max) {
                return String(Int(value))
            }
            return String(value)
        case .bool(let value):
            return value ? "true" : "false"
        case .object:
            return "{…}"
        case .array:
            return "[…]"
        case .null:
            return "null"
        }
    }
}

/// Swift 6 Strict-Concurrency SSE frame parser and auto-reconnecting stream.
public struct OmniSSEStream: Sendable {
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

                while !Task.isCancelled {
                    onStateChange?(lastEventId == nil ? .connecting : .reconnecting)

                    let path = sessionId.map { "api/v1/sessions/\($0)/events" } ?? "api/v1/events"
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
                        guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
                            throw URLError(.badServerResponse)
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
                                lineBuffer.append(byte)
                            }
                        }
                    } catch {
                        if Task.isCancelled { break }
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

    private static func summarizeToolArgs(_ args: [String: SSEJSONValue]?) -> String {
        guard let args, !args.isEmpty else { return "" }
        let orderedKeys = args.keys.sorted()
        let visible = orderedKeys.prefix(4).map { key in
            "\(key)=\(args[key]!.compactDescription)"
        }
        var summary = visible.joined(separator: ", ")
        if orderedKeys.count > 4 {
            summary += ", …"
        }
        return String(summary.prefix(180))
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

        case "message.delta":
            struct P: Decodable {
                struct Body: Decodable { let messageId: String; let delta: String; let reasoningDelta: String? }
                let payload: Body
            }
            guard let parsed = try? decoder.decode(P.self, from: data) else { return nil }
            return .messageDelta(
                sessionId: env.sessionId,
                messageId: parsed.payload.messageId,
                delta: parsed.payload.delta,
                reasoningDelta: parsed.payload.reasoningDelta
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

        case "tool.call":
            struct P: Decodable {
                struct Body: Decodable {
                    let messageId: String?
                    let callId: String
                    let engine: EngineKind
                    let toolName: String
                    let args: [String: SSEJSONValue]?
                }
                let payload: Body
            }
            guard let parsed = try? decoder.decode(P.self, from: data) else { return nil }
            return .toolCall(
                sessionId: env.sessionId,
                messageId: parsed.payload.messageId,
                callId: parsed.payload.callId,
                engine: parsed.payload.engine,
                toolName: parsed.payload.toolName,
                argsSummary: Self.summarizeToolArgs(parsed.payload.args)
            )

        case "tool.result":
            struct P: Decodable {
                struct Body: Decodable {
                    let messageId: String?
                    let callId: String
                    let engine: EngineKind
                    let toolName: String
                    let ok: Bool
                }
                let payload: Body
            }
            guard let parsed = try? decoder.decode(P.self, from: data) else { return nil }
            return .toolResult(
                sessionId: env.sessionId,
                messageId: parsed.payload.messageId,
                callId: parsed.payload.callId,
                engine: parsed.payload.engine,
                toolName: parsed.payload.toolName,
                ok: parsed.payload.ok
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
