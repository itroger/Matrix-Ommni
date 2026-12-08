import Foundation

/// Adapter between the native `OmniSessionStore.transcript` stream and the
/// versioned WebView wire protocol (`ChatMessageWire`, `v: 1`).
///
/// Push policy — minimal traffic for the same visual result:
/// - message set / role / tool identity changes → full `setMessages`
/// - pure growth of a streaming message body → `appendChunk` deltas
///   (the bridge coalesces them on its ~55 ms cadence)
/// - `streaming → done` transitions → `finishStream` (final AST close-out
///   and full syntax highlighting in Streamdown)
/// - anything unexpected (shrunk/replaced content) → full `setMessages`
///
/// Wire IDs are derived deterministically from entry/part IDs (mirroring
/// `OmniSessionStore.legacyParts`) so successive syncs of the same logical
/// message always address the same JS store object.
/// Minimal bridge surface `TranscriptBridgeSync.sync` needs; concrete
/// `MarkdownWebBridge` conforms, and tests record traffic with a stub.
@MainActor
public protocol TranscriptWireSink: AnyObject {
    func setMessages(_ messages: [ChatMessageWire])
    func upsertMessage(_ message: ChatMessageWire)
    func appendChunk(messageId: String, delta: String, target: String)
    func finishStream(messageId: String, usage: TokenUsageWire?)
}

extension MarkdownWebBridge: TranscriptWireSink {}

@MainActor
public final class TranscriptBridgeSync {

    /// Last snapshot pushed (or about to be flushed) to the WebView.
    private var lastWires: [ChatMessageWire] = []

    public init() {}

    /// Push the current native transcript snapshot into the render WebView.
    public func sync(
        _ entries: [TranscriptEntry],
        bridge: TranscriptWireSink,
        hideRunningQuestion: Bool = false
    ) {
        let next = Self.wires(from: entries, hideRunningQuestion: hideRunningQuestion)
        defer { lastWires = next }

        // Different message set (count or identity) → full snapshot. Also
        // covers the very first sync after mount and session switches.
        guard next.count == lastWires.count,
              next.map(\.id) == lastWires.map(\.id) else {
            bridge.setMessages(next)
            return
        }

        var deltas: [(id: String, target: String, delta: String)] = []
        var finished: [(id: String, usage: TokenUsageWire?)] = []
        var upserts: [ChatMessageWire] = []

        for (new, old) in zip(next, lastWires) {
            // Parts-based turns are replaced wholesale (tool status/args,
            // question answers and todo snapshots mutate in place, so
            // append-only deltas cannot express them).
            if new.parts != nil || old.parts != nil {
                if new != old { upserts.append(new) }
                continue
            }
            // Any structural drift on an existing message falls back to a
            // full snapshot; the JS store mutates objects by identity so
            // Streamdown's per-message memo still survives.
            guard new.role == old.role,
                  new.toolName == old.toolName,
                  new.toolStatus == old.toolStatus else {
                bridge.setMessages(next)
                return
            }

            switch (old.streamState, new.streamState) {
            case (.streaming, .done):
                finished.append((new.id, new.usage))
            case (.streaming, .streaming), (.done, .done), (.idle, .idle):
                break
            default:
                bridge.setMessages(next)
                return
            }

            // Content/reasoning may only grow incrementally during a stream.
            guard new.content.hasPrefix(old.content) else {
                bridge.setMessages(next)
                return
            }
            if new.content.count > old.content.count {
                deltas.append(
                    (new.id, "content", String(new.content.dropFirst(old.content.count)))
                )
            }

            let newReasoning = new.reasoning ?? ""
            let oldReasoning = old.reasoning ?? ""
            guard newReasoning.hasPrefix(oldReasoning) else {
                bridge.setMessages(next)
                return
            }
            if newReasoning.count > oldReasoning.count {
                deltas.append(
                    (new.id, "reasoning", String(newReasoning.dropFirst(oldReasoning.count)))
                )
            }
        }

        // Pure no-op sync (e.g. a re-render triggered by unrelated state):
        // keep the wire quiet.
        guard !deltas.isEmpty || !finished.isEmpty || !upserts.isEmpty else { return }

        for message in upserts {
            bridge.upsertMessage(message)
        }

        for delta in deltas {
            bridge.appendChunk(messageId: delta.id, delta: delta.delta, target: delta.target)
        }
        // finishStream flushes any in-flight chunk first, so it must come
        // after the deltas above.
        for item in finished {
            bridge.finishStream(messageId: item.id, usage: item.usage)
        }
    }

    // MARK: - TranscriptEntry → ChatMessageWire

    /// Deterministic mapping of one native transcript into wire messages.
    /// Repeated calls over the same logical state produce identical IDs.
    public static func wires(
        from entries: [TranscriptEntry],
        hideRunningQuestion: Bool = false
    ) -> [ChatMessageWire] {
        var out: [ChatMessageWire] = []
        var order = 0

        func push(
            _ role: ChatMessageWire.Role,
            id: String,
            content: String = "",
            reasoning: String? = nil,
            toolName: String? = nil,
            toolStatus: ChatMessageWire.ToolStatus? = nil,
            streaming: Bool = false,
            turnId: String? = nil,
            mode: String? = nil,
            modelId: String? = nil,
            createdAt: String? = nil,
            completedAt: String? = nil,
            usage: TokenUsageWire? = nil,
            args: [String: JSONValue]? = nil,
            result: JSONValue? = nil,
            toolStartedAt: String? = nil,
            toolCompletedAt: String? = nil,
            hideText: Bool? = nil
        ) {
            out.append(
                ChatMessageWire(
                    id: id,
                    role: role,
                    order: order,
                    content: content,
                    reasoning: reasoning,
                    toolName: toolName,
                    toolStatus: toolStatus,
                    streamState: streaming ? .streaming : .done,
                    elapsedSec: Self.elapsedLabel(createdAt: createdAt, completedAt: completedAt),
                    mode: mode,
                    modelId: modelId,
                    createdAt: createdAt,
                    completedAt: completedAt,
                    turnId: turnId,
                    usage: usage,
                    hideText: hideText,
                    args: args,
                    result: result,
                    toolStartedAt: toolStartedAt,
                    toolCompletedAt: toolCompletedAt
                )
            )
            order += 1
        }

        for entry in entries {
            // User turn: one bubble, copy affordance comes from the web layer.
            if entry.role == .user {
                push(.user, id: entry.id, content: entry.content)
                continue
            }

            // Assistant turn with authoritative parts: ONE message carrying
            // the full ordered parts, rendered by the shared PartsTimeline
            // (identical to the Web workbench: activity folding, todo and
            // question cards, error / no-text notes).
            if !entry.parts.isEmpty {
                out.append(
                    ChatMessageWire(
                        id: entry.id,
                        role: .assistant,
                        order: order,
                        content: "",
                        streamState: entry.streaming ? .streaming : .done,
                        parts: entry.parts.map(normalized),
                        elapsedSec: Self.elapsedLabel(createdAt: entry.createdAt, completedAt: entry.completedAt),
                        mode: entry.mode.rawValue,
                        modelId: entry.modelId,
                        createdAt: entry.createdAt,
                        completedAt: entry.completedAt,
                        turnId: entry.id,
                        usage: Self.usageWire(entry.usage),
                        error: (entry.error?.isEmpty == false) ? entry.error : nil,
                        interrupted: entry.interrupted,
                        hideRunningQuestion: hideRunningQuestion
                    )
                )
                order += 1
                for diff in entry.diffs {
                    var block = ""
                    if !diff.filePath.isEmpty { block += "**\(diff.filePath)**\n\n" }
                    block += "```diff\n\(diff.unifiedDiff)\n```"
                    push(.assistant, id: "\(entry.id):diff:\(diff.id)", content: block, streaming: entry.streaming)
                }
                continue
            }

            // Legacy assistant turn: ordered parts are authoritative. Entries
            // persisted before parts were tracked (and live events without
            // parts) fall back to the same legacy synthesis the store uses,
            // so IDs stay stable across the transition.
            let parts = entry.parts.isEmpty ? legacyParts(for: entry) : entry.parts

            // Web parity: a streaming turn with nothing visible yet still
            // renders the animated logo + "正在思考…" indicator. The store
            // appends an empty assistant entry on message.started, and the
            // Web reducer keeps it (streaming, empty), so its transcript
            // view shows ThinkingDots immediately. Without this placeholder
            // the same entry maps to zero wire messages and the macOS
            // transcript stays blank until the first delta arrives.
            if entry.streaming,
               parts.isEmpty,
               entry.diffs.isEmpty,
               entry.error?.isEmpty != false {
                push(
                    .assistant,
                    id: entry.id,
                    streaming: true,
                    turnId: entry.id,
                    mode: entry.mode.rawValue,
                    modelId: entry.modelId,
                    createdAt: entry.createdAt
                )
                continue
            }
            // Image turns are a visual response; the Web host hides all
            // assistant prose so the generated image is the only answer
            // content (TranscriptView's `!hasImageTool &&` guard).
            let hasImageTool = parts.contains { part in
                part.kind == .tool && Self.isImageToolName(part.toolName)
            }

            for part in parts {
                let id = "\(entry.id):\(part.partId)"
                switch part.kind {
                case .reasoning:
                    push(.reasoning, id: id, content: part.text ?? "", streaming: entry.streaming)
                case .tool:
                    push(
                        .tool,
                        id: id,
                        toolName: part.toolName ?? part.callId ?? "tool",
                        toolStatus: wireToolStatus(part.status?.rawValue, completedAt: part.completedAt),
                        streaming: entry.streaming && part.status == .running,
                        args: part.args,
                        result: part.result,
                        toolStartedAt: part.startedAt,
                        toolCompletedAt: part.completedAt
                    )
                case .text:
                    // The closing text part carries the turn-level action
                    // metadata (复制 / 重做 / mode / model / time row). Prose
                    // is hidden for image turns (Web parity via `hideText`).
                    push(
                        .assistant,
                        id: id,
                        content: part.text ?? "",
                        streaming: entry.streaming,
                        turnId: entry.id,
                        mode: entry.mode.rawValue,
                        modelId: entry.modelId,
                        createdAt: entry.createdAt,
                        completedAt: entry.completedAt,
                        usage: Self.usageWire(entry.usage),
                        hideText: hasImageTool ? true : nil
                    )
                }
            }

            // Code diffs ride along as fenced ```diff blocks appended to the
            // turn (the v:1 protocol has no dedicated diff message kind).
            for diff in entry.diffs {
                var block = ""
                if !diff.filePath.isEmpty { block += "**\(diff.filePath)**\n\n" }
                block += "```diff\n\(diff.unifiedDiff)\n```"
                push(.assistant, id: "\(entry.id):diff:\(diff.id)", content: block, streaming: entry.streaming)
            }

            // Terminal failures surface as a failed tool-style row.
            if let error = entry.error, !error.isEmpty {
                push(
                    .tool,
                    id: "\(entry.id):error",
                    content: "✗ \(error)",
                    toolName: "error",
                    toolStatus: .failed
                )
            }
        }

        return out
    }

    /// `TokenUsage` (optional ints) → wire usage; nil when unreported.
    private static func usageWire(_ usage: TokenUsage?) -> TokenUsageWire? {
        guard let usage else { return nil }
        let prompt = max(0, usage.promptTokens ?? 0)
        let completion = max(0, usage.completionTokens ?? 0)
        guard prompt + completion > 0 else { return nil }
        return TokenUsageWire(promptTokens: prompt, completionTokens: completion, totalTokens: prompt + completion)
    }

    /// Mirrors the Web workbench's elapsed computation: "3.2s" once the
    /// turn has both a start and a completion timestamp, empty otherwise.
    private static func elapsedLabel(createdAt: String?, completedAt: String?) -> String? {
        guard let createdAt, let completedAt,
              let start = parseISO(createdAt),
              let end = parseISO(completedAt) else { return nil }
        let seconds = max(0.1, end.timeIntervalSince(start))
        return String(format: "%.1fs", seconds)
    }

    private static func parseISO(_ raw: String) -> Date? {
        if let date = isoFractional.date(from: raw) { return date }
        return isoPlain.date(from: raw)
    }

    private static let isoFractional: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter
    }()

    private static let isoPlain = ISO8601DateFormatter()

    /// The TS `TranscriptPart` union requires `text` on text/reasoning parts
    /// and `args` / `startedAt` on tool parts; the Swift struct is flat and
    /// tolerant, so fill the gaps before crossing the bridge.
    private static func normalized(_ part: TranscriptPart) -> TranscriptPart {
        switch part.kind {
        case .text, .reasoning:
            return TranscriptPart(kind: part.kind, partId: part.partId, text: part.text ?? "")
        case .tool:
            return TranscriptPart(
                kind: .tool,
                partId: part.partId,
                callId: part.callId ?? part.partId,
                toolName: part.toolName ?? "tool",
                args: part.args ?? [:],
                status: part.status ?? .running,
                result: part.result,
                startedAt: part.startedAt ?? "",
                completedAt: part.completedAt
            )
        }
    }

    /// Mirrors `OmniSessionStore.legacyParts` so synthesized and stored
    /// parts produce the same wire IDs.
    private static func legacyParts(for entry: TranscriptEntry) -> [TranscriptPart] {
        var parts: [TranscriptPart] = []
        if !entry.reasoning.isEmpty {
            parts.append(
                TranscriptPart(kind: .reasoning, partId: "\(entry.id):reasoning", text: entry.reasoning)
            )
        }
        for tool in entry.tools {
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
        if !entry.content.isEmpty {
            parts.append(TranscriptPart(kind: .text, partId: "\(entry.id):content", text: entry.content))
        }
        return parts
    }

    private static func wireToolStatus(_ raw: String?, completedAt: String?) -> ChatMessageWire.ToolStatus {
        switch raw {
        case "running": return .running
        case "error": return .failed
        case "success": return .succeeded
        default: return completedAt == nil ? .running : .succeeded
        }
    }

    /// Mirrors the shared TS `isImageTool` (image-card.tsx): the builtin
    /// image tools get the first-class preview card on every host.
    private static func isImageToolName(_ toolName: String?) -> Bool {
        guard let name = toolName?.lowercased() else { return false }
        return name == "image.generate" || name == "image.edit"
    }
}
