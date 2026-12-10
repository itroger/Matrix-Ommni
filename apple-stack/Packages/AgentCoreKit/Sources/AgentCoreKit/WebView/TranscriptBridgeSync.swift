import Foundation

/// Adapter between the native `OmniSessionStore.transcript` stream and the
/// versioned WebView wire protocol (`ChatMessageWire`, `v: 1`).
///
/// Push policy — ordered parts are the only assistant state:
/// - message set / identity changes → full `setMessages`
/// - any changed message → coalesced `upsertMessage`
///
/// Wire IDs are derived deterministically from entry/part IDs so successive
/// syncs of the same logical message always address the same JS store object.
/// Minimal bridge surface `TranscriptBridgeSync.sync` needs; concrete
/// `MarkdownWebBridge` conforms, and tests record traffic with a stub.
@MainActor
public protocol TranscriptWireSink: AnyObject {
    func setMessages(_ messages: [ChatMessageWire])
    func upsertMessage(_ message: ChatMessageWire)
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

        for (new, old) in zip(next, lastWires) where new != old {
            bridge.upsertMessage(new)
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

        for entry in entries {
            // User turn: one bubble, copy affordance comes from the web layer.
            if entry.role == .user {
                out.append(
                    ChatMessageWire(
                        id: entry.id,
                        role: .user,
                        order: order,
                        content: entry.content
                    )
                )
                order += 1
                continue
            }

            let parts = entry.parts.map(normalized)
            let errorText = entry.error?.isEmpty == false ? entry.error : nil
            // A completed turn with no parts, diffs or error renders nothing;
            // a streaming turn still emits a placeholder so the WebView can
            // show ThinkingDots before the first part arrives.
            if !entry.streaming, parts.isEmpty, entry.diffs.isEmpty, errorText == nil {
                continue
            }

            // One assistant message carries the full ordered parts, rendered
            // by the shared PartsTimeline (activity folding, todo / question
            // cards, error and no-text notes) exactly like the Web workbench.
            out.append(
                ChatMessageWire(
                    id: entry.id,
                    role: .assistant,
                    order: order,
                    content: "",
                    streamState: entry.streaming ? .streaming : .done,
                    parts: parts,
                    elapsedSec: Self.elapsedLabel(
                        createdAt: entry.createdAt,
                        completedAt: entry.completedAt
                    ),
                    mode: entry.mode.rawValue,
                    modelId: entry.modelId,
                    createdAt: entry.createdAt,
                    completedAt: entry.completedAt,
                    turnId: entry.id,
                    usage: Self.usageWire(entry.usage),
                    error: errorText,
                    interrupted: entry.interrupted,
                    hideRunningQuestion: hideRunningQuestion
                )
            )
            order += 1

            // Code diffs ride along as ordered text parts (the v:1 protocol
            // has no dedicated diff message kind).
            for diff in entry.diffs {
                var block = ""
                if !diff.filePath.isEmpty { block += "**\(diff.filePath)**\n\n" }
                block += "```diff\n\(diff.unifiedDiff)\n```"
                out.append(
                    ChatMessageWire(
                        id: "\(entry.id):diff:\(diff.id)",
                        role: .assistant,
                        order: order,
                        content: "",
                        streamState: entry.streaming ? .streaming : .done,
                        parts: [
                            TranscriptPart(
                                kind: .text,
                                partId: "\(entry.id):diff:\(diff.id)",
                                text: block
                            )
                        ]
                    )
                )
                order += 1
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

}
