import Foundation

// ---------------------------------------------------------------------------
// Handwritten client layer
// ---------------------------------------------------------------------------
// Wire types (Codable & Sendable structs/enums) are GENERATED from
// contracts/schemas/*.json into GeneratedContracts.swift. Run:
//
//     bun contracts/codegen/generate.ts
//
// This file only contains:
//   - type aliases preserving the historical Omni* type names,
//   - tolerant decoding helpers (JSONValue, FormAnswerValue),
//   - display/grouping/question-answer client logic,
//   - the OmniSSEEvent enum and its tolerant decode mapping,
//   - pure UI enums (ConnectionState) and computed Identifiable ids.
// ---------------------------------------------------------------------------

// MARK: - Historical type aliases

public typealias OmniSession = Session
public typealias OmniMessage = Message
public typealias OmniMessageMetadata = MessageMetadata
public typealias OmniMessageError = MessageError

// MARK: - Agent-server log streams
//
// Mirrors the handwritten TS client types in client-sdk's index.ts (the
// logs endpoints have no contracts/schemas entry, so the Swift layer
// defines its wire types here as well).

public struct LogStreamSummary: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let file: String
    public let sizeBytes: Int
    public let modifiedAt: String

    public init(id: String, file: String, sizeBytes: Int, modifiedAt: String) {
        self.id = id
        self.file = file
        self.sizeBytes = sizeBytes
        self.modifiedAt = modifiedAt
    }
}

public struct LogsCatalog: Codable, Sendable, Equatable {
    public let dir: String
    public let streams: [LogStreamSummary]

    public init(dir: String, streams: [LogStreamSummary]) {
        self.dir = dir
        self.streams = streams
    }
}

public struct LogTailResponse: Codable, Sendable, Equatable {
    public let stream: String
    public let file: String
    public let sizeBytes: Int
    public let truncated: Bool
    public let lines: Int
    public let content: String

    public init(
        stream: String,
        file: String,
        sizeBytes: Int,
        truncated: Bool,
        lines: Int,
        content: String
    ) {
        self.stream = stream
        self.file = file
        self.sizeBytes = sizeBytes
        self.truncated = truncated
        self.lines = lines
        self.content = content
    }
}

// MARK: - MCP Catalog (Web workbench `McpPanel` parity)

/// Matrix Chat MCP registry tool — mirrors client-sdk `MCPToolSummary`
/// (`GET /api/mastra/matrix/mcp/tools`). `inputSchema` is present on the wire but not
/// decoded: neither client renders it in the MCP panel.
public struct MCPToolSummary: Codable, Sendable, Equatable, Identifiable {
    public let name: String
    public let serverId: String
    public let description: String
    public let riskLevel: String

    public var id: String { "\(serverId)/\(name)" }

    public init(name: String, serverId: String, description: String, riskLevel: String) {
        self.name = name
        self.serverId = serverId
        self.description = description
        self.riskLevel = riskLevel
    }
}

/// OpenCode-native MCP server (Code mode's tool source) — mirrors
/// client-sdk `OpenCodeMCPServer` (`GET /api/mastra/matrix/opencode/mcp`).
public struct OpenCodeMCPServer: Codable, Sendable, Equatable, Identifiable {
    public let name: String
    public let title: String?
    public let status: String

    public var id: String { name }

    public init(name: String, title: String? = nil, status: String) {
        self.name = name
        self.title = title
        self.status = status
    }
}

/// OpenCode slash command — mirrors `GET /api/mastra/matrix/opencode/commands`.
public struct OpenCodeCommandInfo: Codable, Sendable, Equatable, Identifiable {
    public let name: String
    public let description: String?

    public var id: String { name }

    public init(name: String, description: String? = nil) {
        self.name = name
        self.description = description
    }
}

/// OpenCode skill — mirrors `GET /api/mastra/matrix/opencode/skills`.
public struct OpenCodeSkillInfo: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let name: String
    public let description: String?
    public let autoinvoke: Bool?
    public let path: String
    public let content: String

    public init(
        id: String,
        name: String,
        description: String? = nil,
        autoinvoke: Bool? = nil,
        path: String,
        content: String
    ) {
        self.id = id
        self.name = name
        self.description = description
        self.autoinvoke = autoinvoke
        self.path = path
        self.content = content
    }
}

/// Chat-mode Mastra Workspace skill — mirrors `GET /api/mastra/matrix/chat/workspace/skills`.
public struct ChatWorkspaceSkillSummary: Codable, Sendable, Equatable, Identifiable {
    public var id: String { name }
    public let name: String
    public let description: String
    public let source: String
    public let path: String?

    public init(
        name: String,
        description: String,
        source: String,
        path: String? = nil
    ) {
        self.name = name
        self.description = description
        self.source = source
        self.path = path
    }
}

/// Source descriptor for an OpenCode reference.
public enum OpenCodeReferenceSource: Codable, Sendable, Equatable {
    case local(path: String)
    case git(repository: String, branch: String?)

    private enum CodingKeys: String, CodingKey {
        case type, path, repository, branch
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let type = try container.decode(String.self, forKey: .type)
        switch type {
        case "local":
            self = .local(path: try container.decode(String.self, forKey: .path))
        case "git":
            self = .git(
                repository: try container.decode(String.self, forKey: .repository),
                branch: try container.decodeIfPresent(String.self, forKey: .branch)
            )
        default:
            throw DecodingError.dataCorruptedError(
                forKey: .type,
                in: container,
                debugDescription: "Unknown OpenCodeReferenceSource type: \(type)"
            )
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .local(let path):
            try container.encode("local", forKey: .type)
            try container.encode(path, forKey: .path)
        case .git(let repository, let branch):
            try container.encode("git", forKey: .type)
            try container.encode(repository, forKey: .repository)
            try container.encodeIfPresent(branch, forKey: .branch)
        }
    }
}

/// OpenCode reference — mirrors `GET /api/mastra/matrix/opencode/references`.
public struct OpenCodeReferenceInfo: Codable, Sendable, Equatable, Identifiable {
    public let name: String
    public let path: String
    public let description: String?
    public let hidden: Bool?
    public let source: OpenCodeReferenceSource

    public var id: String { name }

    public init(
        name: String,
        path: String,
        description: String? = nil,
        hidden: Bool? = nil,
        source: OpenCodeReferenceSource
    ) {
        self.name = name
        self.path = path
        self.description = description
        self.hidden = hidden
        self.source = source
    }
}

/// OpenCode workspace filesystem entry — mirrors `fs/find` and `fs/list`.
public struct OpenCodeFsEntry: Codable, Sendable, Equatable, Identifiable {
    public let path: String
    public let type: String

    public var id: String { path }

    public init(path: String, type: String) {
        self.path = path
        self.type = type
    }
}

/// OpenCode file read result — mirrors `fs/read` and `skills/:skillId/file`.
public struct OpenCodeFileReadResult: Codable, Sendable, Equatable {
    public let path: String
    public let content: String
    public let encoding: String
    public let sizeBytes: Int

    public init(path: String, content: String, encoding: String, sizeBytes: Int) {
        self.path = path
        self.content = content
        self.encoding = encoding
        self.sizeBytes = sizeBytes
    }
}

/// OpenCode file write result — mirrors `POST /api/mastra/matrix/opencode/fs/write`.
public struct OpenCodeFsWriteResult: Codable, Sendable, Equatable {
    public let path: String

    public init(path: String) {
        self.path = path
    }
}

/// Response for `POST /api/mastra/matrix/sessions/:id/command`.
public struct SessionCommandResponse: Codable, Sendable, Equatable {
    public let accepted: Bool
    public let messageId: String
    public let mode: InteractionMode
    public let command: String

    public init(accepted: Bool, messageId: String, mode: InteractionMode, command: String) {
        self.accepted = accepted
        self.messageId = messageId
        self.mode = mode
        self.command = command
    }
}

/// Response for `POST /api/mastra/matrix/sessions/:id/skill`.
public struct SessionSkillResponse: Codable, Sendable, Equatable {
    public let activated: Bool
    public let skillId: String
    public let sessionId: String
    public let accepted: Bool?
    public let messageId: String?
    public let opencodeSessionId: String?

    public init(
        activated: Bool,
        skillId: String,
        sessionId: String,
        accepted: Bool? = nil,
        messageId: String? = nil,
        opencodeSessionId: String? = nil
    ) {
        self.activated = activated
        self.skillId = skillId
        self.sessionId = sessionId
        self.accepted = accepted
        self.messageId = messageId
        self.opencodeSessionId = opencodeSessionId
    }
}

// MARK: - Display helpers

extension InteractionMode {
    public var displayName: String {
        switch self {
        case .chat: return "Chat"
        case .code: return "Code"
        }
    }
}

extension ModelTier {
    /// Legacy DB rows may still store `"auto"`; unknown tiers fall back to
    /// `.local` instead of failing the whole event decode.
    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        let raw = try container.decode(String.self)
        self = ModelTier(rawValue: raw) ?? .local
    }

    public var sourceBadge: String {
        switch self {
        case .local: return "MLX"
        case .cloudFast, .cloudReasoning: return "DeepSeek"
        }
    }

    public func displayTitle(for mode: InteractionMode, cloudModel: String? = nil) -> String {
        switch self {
        case .local: return "Gemma 4 12B"
        case .cloudFast, .cloudReasoning: return ModelDisplayName.cloud(cloudModel)
        }
    }
}

public enum ModelDisplayName {
    /// Human-readable labels for cloud model IDs. Keep in sync with
    /// `ts-stack/packages/shared-types/src/model-display.ts`.
    private static let cloudLabels: [String: String] = [
        "deepseek-flash": "DeepSeek V4.1 Flash",
        "deepseek-v4.1-flash-1017": "DeepSeek V4.1 Flash 1017",
        "deepseek/deepseek-v4.1-flash-1017": "DeepSeek V4.1 Flash 1017",
        "deepseek-chat": "DeepSeek Chat",
        "deepseek-reasoner": "DeepSeek Reasoner",
        "glm-5.3": "GLM-5.3",
        "glm-5.3-air": "GLM-5.3 Air",
        "glm-4.6": "GLM-4.6",
        "glm-4.5": "GLM-4.5",
    ]

    /// Resolves the configured cloud model ID into a display name. Unknown IDs
    /// are humanized instead of showing a stale alias.
    public static func cloud(_ modelId: String?) -> String {
        guard let raw = modelId?.trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty else {
            return "DeepSeek"
        }
        if let known = cloudLabels[raw] {
            return known
        }

        let words = raw.split(whereSeparator: { $0 == "-" || $0 == "_" || $0 == "/" })
        let name = words.map { word -> String in
            if word.lowercased() == "deepseek" { return "DeepSeek" }
            if word.lowercased() == "glm" { return "GLM" }
            if word.count <= 3, word.contains(where: { $0.isNumber }) {
                return word.uppercased()
            }
            return String(word.prefix(1)).uppercased() + String(word.dropFirst())
        }.joined(separator: " ")
        return name.isEmpty ? "DeepSeek" : name
    }

    /// Human-readable label for a local MLX model id (26B / E4B have known
    /// friendly names; other repos fall back to the humanized last segment).
    public static func local(_ modelId: String?) -> String {
        guard let raw = modelId?.trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty else {
            return "Local MLX"
        }
        let lower = raw.lowercased()
        if lower.contains("26b") { return "Gemma 4 26B A4B" }
        if lower.contains("12b") { return "Gemma 4 12B" }
        if lower.contains("e4b") { return "Gemma 4 E4B OptiQ" }
        if lower.contains("pup") { return "FLUX 3 Klein PUP 4bit" }
        let last = raw.split(separator: "/").last.map(String.init) ?? raw
        return cloud(last)
    }
}

// MARK: - Tolerant JSON decoding

/// Public JSON tree used by authoritative transcript parts (tool args/results).
public enum JSONValue: Codable, Sendable, Equatable {
    case string(String)
    case number(Double)
    case bool(Bool)
    case object([String: JSONValue])
    case array([JSONValue])
    case null

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if container.decodeNil() {
            self = .null
        } else if let value = try? container.decode(Bool.self) {
            self = .bool(value)
        } else if let value = try? container.decode(Double.self) {
            self = .number(value)
        } else if let value = try? container.decode(String.self) {
            self = .string(value)
        } else if let value = try? container.decode([JSONValue].self) {
            self = .array(value)
        } else if let value = try? container.decode([String: JSONValue].self) {
            self = .object(value)
        } else {
            throw DecodingError.dataCorruptedError(
                in: container,
                debugDescription: "Unsupported JSON value"
            )
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .string(let value): try container.encode(value)
        case .number(let value): try container.encode(value)
        case .bool(let value): try container.encode(value)
        case .object(let value): try container.encode(value)
        case .array(let value): try container.encode(value)
        case .null: try container.encodeNil()
        }
    }

    public var compactDescription: String {
        switch self {
        case .string(let value):
            let trimmed = value.replacingOccurrences(of: "\n", with: " ")
            if trimmed.count > 60 { return "\"\(trimmed.prefix(57))…\"" }
            return "\"\(trimmed)\""
        case .number(let value):
            if value.rounded() == value, value >= Double(Int.min), value <= Double(Int.max) {
                return String(Int(value))
            }
            return String(value)
        case .bool(let value): return value ? "true" : "false"
        case .object: return "{…}"
        case .array: return "[…]"
        case .null: return "null"
        }
    }
}

/// One answer value for a form reply: string / number / bool / multi-select.
public enum FormAnswerValue: Codable, Sendable, Equatable {
    case text(String)
    case number(Double)
    case bool(Bool)
    case list([String])

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if let value = try? container.decode(Bool.self) {
            self = .bool(value)
        } else if let value = try? container.decode(Double.self) {
            self = .number(value)
        } else if let value = try? container.decode([String].self) {
            self = .list(value)
        } else {
            self = .text(try container.decode(String.self))
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .text(let value): try container.encode(value)
        case .number(let value): try container.encode(value)
        case .bool(let value): try container.encode(value)
        case .list(let value): try container.encode(value)
        }
    }
}

// MARK: - Transcript grouping (Antigravity-style folding)

public enum TranscriptRenderGroup: Identifiable, Sendable {
    case text(TranscriptPart)
    case activity(id: String, parts: [TranscriptPart])

    public var id: String {
        switch self {
        case .text(let part): return "text-\(part.partId)"
        case .activity(let id, _): return "activity-\(id)"
        }
    }
}

public struct TranscriptActivitySummary: Sendable {
    public let toolCount: Int
    public let reasoningCount: Int
    public let running: Bool
    public let hasError: Bool
    public let startedAt: Date?
    public let completedAt: Date?
}

public enum TranscriptGrouping {
    /// Antigravity-style fold: adjacent reasoning/tool parts become one activity
    /// group, while user-facing text is kept as a separate visible group.
    public static func groups(_ parts: [TranscriptPart]) -> [TranscriptRenderGroup] {
        var groups: [TranscriptRenderGroup] = []
        var activity: [TranscriptPart] = []
        var activityId = ""

        func flush() {
            guard !activity.isEmpty else { return }
            groups.append(
                .activity(
                    id: activityId.isEmpty ? activity[0].partId : activityId,
                    parts: activity
                )
            )
            activity.removeAll(keepingCapacity: true)
            activityId = ""
        }

        for part in parts {
            if part.kind == .text {
                flush()
                groups.append(.text(part))
                continue
            }

            if activity.isEmpty { activityId = part.partId }
            if part.kind == .reasoning,
               let last = activity.last,
               last.kind == .reasoning {
                activity[activity.count - 1] = TranscriptPart(
                    kind: .reasoning,
                    partId: last.partId,
                    text: [last.text, part.text].compactMap { $0 }.joined(separator: "\n\n")
                )
            } else {
                activity.append(part)
            }
        }
        flush()
        return groups
    }

    public static func summarize(_ parts: [TranscriptPart]) -> TranscriptActivitySummary {
        var toolCount = 0
        var reasoningCount = 0
        var running = false
        var hasError = false
        var startedAt: Date?
        var completedAt: Date?

        for part in parts {
            switch part.kind {
            case .reasoning:
                reasoningCount += 1
            case .tool:
                toolCount += 1
                if part.status == .running { running = true }
                if part.status == .error { hasError = true }
                if let date = parseDate(part.startedAt) {
                    startedAt = startedAt.map { min($0, date) } ?? date
                }
                if let date = parseDate(part.completedAt) {
                    completedAt = completedAt.map { max($0, date) } ?? date
                }
            case .text:
                break
            }
        }

        return TranscriptActivitySummary(
            toolCount: toolCount,
            reasoningCount: reasoningCount,
            running: running,
            hasError: hasError,
            startedAt: startedAt,
            completedAt: completedAt
        )
    }

    private static func parseDate(_ value: String?) -> Date? {
        guard let value, !value.isEmpty else { return nil }
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let date = formatter.date(from: value) { return date }
        formatter.formatOptions = [.withInternetDateTime]
        return formatter.date(from: value)
    }
}

// MARK: - Question tool payload (read-only rendering in the transcript)

public struct QuestionOption: Sendable, Equatable {
    public let label: String
    public let description: String?
}

public struct QuestionItem: Sendable, Equatable {
    public let header: String?
    public let question: String
    public let options: [QuestionOption]
    public let multiple: Bool
}

/// Extracts the `questions` array from a `question` tool call's arguments,
/// tolerating the shapes OpenCode produces (array, or a single object).
public enum QuestionToolPayload {
    public static func questions(from args: [String: JSONValue]?) -> [QuestionItem] {
        guard let args else { return [] }
        let raw: [JSONValue]
        if case .array(let items)? = args["questions"] {
            raw = items
        } else if args["question"] != nil {
            raw = [JSONValue.object(args)]
        } else {
            return []
        }

        return raw.compactMap { item in
            guard case .object(let dict) = item else { return nil }
            let questionText = stringValue(dict["question"]) ?? stringValue(dict["text"]) ?? ""
            guard !questionText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
                return nil
            }

            let multiple: Bool
            switch dict["multiple"] ?? dict["multiSelect"] {
            case .bool(let value): multiple = value
            default: multiple = false
            }

            let options: [QuestionOption] = {
                guard case .array(let optionItems)? = dict["options"] else { return [] }
                return optionItems.compactMap { option in
                    switch option {
                    case .string(let label):
                        return QuestionOption(label: label, description: nil)
                    case .object(let optionDict):
                        let label = stringValue(optionDict["label"]) ?? ""
                        guard !label.isEmpty else { return nil }
                        return QuestionOption(
                            label: label,
                            description: stringValue(optionDict["description"])
                        )
                    default:
                        return nil
                    }
                }
            }()

            return QuestionItem(
                header: stringValue(dict["header"]),
                question: questionText,
                options: options,
                multiple: multiple
            )
        }
    }

    public static func isQuestionTool(_ name: String?) -> Bool {
        let set: Set<String> = ["question", "ask_question", "askuserquestion", "ask_user"]
        guard let name else { return false }
        return set.contains(name.lowercased())
    }

    private static func stringValue(_ value: JSONValue?) -> String? {
        guard case .string(let text)? = value else { return nil }
        return text
    }
}

/// Flattens a question tool result into atomic answer strings so option
/// highlighting uses exact matches instead of substring guesses. Mirrors the
/// Web implementation (`apps/web/src/lib/question-answers.ts`).
public enum QuestionAnswers {
    public static func atoms(from result: JSONValue?) -> Set<String> {
        var atoms = Set<String>()

        func addLeaf(_ value: JSONValue) {
            switch value {
            case .string(let text):
                let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !trimmed.isEmpty else { return }
                atoms.insert(trimmed)
                for piece in trimmed.split(whereSeparator: { "\n,;，；、".contains($0) }) {
                    let item = piece.trimmingCharacters(in: .whitespaces)
                    guard !item.isEmpty else { continue }
                    atoms.insert(item)
                    if let eq = item.firstIndex(of: "=") {
                        let value = item[item.index(after: eq)...]
                            .trimmingCharacters(in: .whitespaces)
                            .trimmingCharacters(in: CharacterSet(charactersIn: "\""))
                        if !value.isEmpty { atoms.insert(String(value)) }
                    }
                }
            case .number(let value):
                // Render integral doubles the way JSON/JS would ("42", not "42.0")
                // so option labels like "42" still match exactly.
                if value == value.rounded(), abs(value) < 1e15 {
                    atoms.insert(String(Int(value)))
                } else {
                    atoms.insert(String(value))
                }
            case .bool(let value):
                atoms.insert(String(value))
            case .array(let items):
                items.forEach(addLeaf)
            case .object(let dict):
                dict.values.forEach(addLeaf)
            case .null:
                break
            }
        }

        if case .string(let text)? = result {
            let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
            let looksLikeJSON = (trimmed.hasPrefix("{") && trimmed.hasSuffix("}"))
                || (trimmed.hasPrefix("[") && trimmed.hasSuffix("]"))
            if looksLikeJSON, let data = trimmed.data(using: .utf8),
               let parsed = try? JSONDecoder().decode(JSONValue.self, from: data) {
                addLeaf(parsed)
            } else {
                // OpenCode summarizes answers as `"question"="answer"` pairs;
                // extract pair values first (the question text may contain
                // separators that would break naive splitting).
                let pairRegex = try? NSRegularExpression(pattern: "\"([^\"]*)\"\\s*=\\s*\"([^\"]*)\"")
                if let pairRegex {
                    for match in pairRegex.matches(
                        in: trimmed,
                        range: NSRange(trimmed.startIndex..., in: trimmed)
                    ) where match.numberOfRanges >= 3 {
                        if let answerRange = Range(match.range(at: 2), in: trimmed) {
                            let answer = String(trimmed[answerRange])
                            addLeaf(.string(answer))
                        }
                    }
                }
                addLeaf(.string(trimmed))
            }
        } else if let result {
            addLeaf(result)
        }
        return atoms
    }

    /// Collapsed one-line summary of what the user picked.
    public static func collapsedSummary(
        questions: [QuestionItem],
        atoms: Set<String>
    ) -> String {
        let chosen = questions.flatMap { item in
            item.options.filter { atoms.contains($0.label) }.map { $0.label }
        }
        if !chosen.isEmpty {
            return "已选：\(chosen.joined(separator: "、"))"
        }
        return ""
    }
}

// MARK: - Connection state (client-only)

public enum ConnectionState: String, Sendable, Equatable {
    case idle
    case connecting
    case connected
    case reconnecting
    case disconnected
}

// MARK: - Typed SSE events (tolerant mapping over the generated payloads)

/// Strongly-typed Swift 6 representation of Matrix Agent SSE events.
/// The wire envelope/union is owned by contracts/schemas/sse-events.schema.json;
/// this enum adds client tolerance (unknown event names, legacy aliases).
public enum OmniSSEEvent: Sendable {
    case heartbeat(sessionId: String, timestamp: String)
    case sessionUpdated(session: OmniSession)
    case messageStarted(sessionId: String, messageId: String, engine: EngineKind, modelId: String?)
    case messagePartStarted(
        sessionId: String,
        messageId: String,
        part: TranscriptPart
    )
    case messagePartUpdated(
        sessionId: String,
        messageId: String,
        part: TranscriptPart
    )
    case messagePartDelta(
        sessionId: String,
        messageId: String,
        partId: String,
        kind: String,
        delta: String
    )
    case messageCompleted(
        sessionId: String,
        messageId: String,
        content: String,
        engine: EngineKind,
        modelId: String?,
        usage: TokenUsage?,
        reasoning: String?,
        parts: [TranscriptPart]?,
        finish: String?,
        errorMessage: String?,
        interrupted: Bool?
    )
    case codeDiff(sessionId: String, diff: CodeDiffPayload)
    case approvalRequired(sessionId: String, request: ApprovalRequest)
    case approvalResolved(sessionId: String, approvalId: String, status: ApprovalStatus)
    case formRequested(sessionId: String, form: FormRequest)
    case formResolved(sessionId: String, formId: String, status: String)
    case turnQueued(sessionId: String, messageId: String, content: String, platform: String, position: Int)
    case turnStarted(sessionId: String, messageId: String, remaining: Int)
    case turnQueueCleared(sessionId: String, droppedCount: Int)
    case error(sessionId: String, code: String, message: String, recoverable: Bool)
    case unknown(type: String)
}

// MARK: - Computed Identifiable ids (client-only sugar)

extension CodeDiffPayload: Identifiable {
    public var id: String { "\(messageId ?? "")|\(filePath)" }
}

extension RagSearchHit: Identifiable {
    public var id: String { chunkId }
}

extension WorkspaceDirectoryEntry: Identifiable {
    public var id: String { path }
}

extension TelemetrySpanRecord: Identifiable {
    public var id: String { "\(traceId)-\(spanId)" }
}
