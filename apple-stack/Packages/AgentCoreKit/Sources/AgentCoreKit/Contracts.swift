import Foundation

public enum InteractionMode: String, Codable, Sendable, CaseIterable {
    case chat
    case code

    public var displayName: String {
        switch self {
        case .chat: return "Chat"
        case .code: return "Code"
        }
    }
}

public enum ClientPlatform: String, Codable, Sendable {
    case cli
    case web
    case macos
    case ios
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
        if lower.contains("e4b") { return "Gemma 4 E4B OptiQ" }
        let last = raw.split(separator: "/").last.map(String.init) ?? raw
        return cloud(last)
    }
}

public enum ModelTier: String, Codable, Sendable, CaseIterable {
    case local
    case cloudFast = "cloud-fast"
    case cloudReasoning = "cloud-reasoning"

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
        case .local: return mode == .code ? "Gemma 4 26B" : "Gemma 4 E4B"
        case .cloudFast, .cloudReasoning: return ModelDisplayName.cloud(cloudModel)
        }
    }
}

public enum MessageRole: String, Codable, Sendable {
    case system
    case user
    case assistant
    case tool
}

public enum EngineKind: String, Codable, Sendable {
    case mastra
    case opencode
}

public enum ApprovalRiskLevel: String, Codable, Sendable {
    case low
    case medium
    case high
    case critical
}

public enum ApprovalStatus: String, Codable, Sendable {
    case pending
    case approved
    case denied
    case expired
}

public enum ApprovalDecision: String, Codable, Sendable {
    case approveOnce = "approve_once"
    case approveSession = "approve_session"
    case deny
}

public struct OmniSession: Codable, Sendable, Identifiable, Equatable {
    public let id: String
    public let mode: InteractionMode
    public let title: String
    public let workspacePath: String?
    public let mastraThreadId: String?
    public let opencodeSessionId: String?
    public let modelTier: ModelTier
    public let createdAt: String
    public let updatedAt: String
}

public struct OmniMessageError: Codable, Sendable, Equatable {
    public let type: String?
    public let message: String?
}

public struct OmniMessageMetadata: Codable, Sendable, Equatable {
    public let modelId: String?
    public let reasoning: String?
    public let tools: [ActiveStreamToolSnapshot]?
    public let diffs: [CodeDiffPayload]?
    public let parts: [TranscriptPart]?
    public let finish: String?
    public let interrupted: Bool?
    public let error: OmniMessageError?
}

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

/// One ordered assistant output part, mirroring OpenCode's `content[]`.
public struct TranscriptPart: Codable, Sendable, Equatable, Identifiable {
    public enum Kind: String, Codable, Sendable {
        case text
        case reasoning
        case tool
    }

    public let kind: Kind
    public let partId: String
    public let text: String?
    public let callId: String?
    public let toolName: String?
    public let args: [String: JSONValue]?
    public let status: String?
    public let result: JSONValue?
    public let startedAt: String?
    public let completedAt: String?

    public var id: String { partId }

    public init(
        kind: Kind,
        partId: String,
        text: String? = nil,
        callId: String? = nil,
        toolName: String? = nil,
        args: [String: JSONValue]? = nil,
        status: String? = nil,
        result: JSONValue? = nil,
        startedAt: String? = nil,
        completedAt: String? = nil
    ) {
        self.kind = kind
        self.partId = partId
        self.text = text
        self.callId = callId
        self.toolName = toolName
        self.args = args
        self.status = status
        self.result = result
        self.startedAt = startedAt
        self.completedAt = completedAt
    }
}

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
                if part.status == "running" { running = true }
                if part.status == "error" { hasError = true }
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

public struct OmniMessage: Codable, Sendable, Identifiable {
    public let id: String
    public let sessionId: String
    public let role: MessageRole
    public let mode: InteractionMode
    public let platform: ClientPlatform?
    public let content: String
    public let metadata: OmniMessageMetadata?
    public let createdAt: String
}

public struct PromptContext: Codable, Sendable {
    public let activeApp: String?
    public let selectedText: String?
    public let activeFilePath: String?
    public let cursorLine: Int?

    public init(
        activeApp: String? = nil,
        selectedText: String? = nil,
        activeFilePath: String? = nil,
        cursorLine: Int? = nil
    ) {
        self.activeApp = activeApp
        self.selectedText = selectedText
        self.activeFilePath = activeFilePath
        self.cursorLine = cursorLine
    }
}

public struct CodeDiffPayload: Codable, Sendable, Identifiable, Equatable {
    public var id: String { "\(messageId ?? "")|\(filePath)" }
    public let filePath: String
    public let originalContent: String
    public let modifiedContent: String
    public let unifiedDiff: String
    public let additions: Int?
    public let deletions: Int?
    public let status: String?
    public let messageId: String?
}

public struct ApprovalRequest: Codable, Sendable, Identifiable, Equatable {
    public let id: String
    public let sessionId: String
    public let engine: String
    public let toolName: String
    public let riskLevel: ApprovalRiskLevel
    public let summary: String
    public let status: ApprovalStatus
    public let decidedByPlatform: ClientPlatform?
    public let reason: String?
    public let expiresAt: String?
    public let createdAt: String
    public let decidedAt: String?
}

public struct WorkspaceDirectoryEntry: Codable, Sendable, Identifiable {
    public var id: String { path }
    public let name: String
    public let path: String
    public let isGitRepo: Bool
}

public struct WorkspaceListResponse: Codable, Sendable {
    public let defaultWorkspace: String
    public let currentDir: String
    public let parentDir: String?
    public let entries: [WorkspaceDirectoryEntry]
}

public struct OmniHealthStatus: Codable, Sendable {
    public struct ServiceFlag: Codable, Sendable {
        public let ok: Bool
        public let version: String?
        public let error: String?
    }
    public struct CloudFlag: Codable, Sendable {
        public let configured: Bool
        public let baseUrl: String
        public let model: String
        public let provider: String?
    }
    public struct MlxModel: Codable, Sendable, Identifiable, Equatable {
        public let id: String
        public let role: String
    }
    public struct Services: Codable, Sendable {
        public let postgres: ServiceFlag
        public let mlxLocal: ServiceFlag
        public let opencodeV2: ServiceFlag
        public let cloud: CloudFlag?
        public let mlxModels: [MlxModel]?
        public let mcpToolsCount: Int
    }

    public let status: String
    public let timestamp: String
    public let services: Services
}

public struct TokenUsage: Codable, Sendable, Equatable {
    public let promptTokens: Int?
    public let completionTokens: Int?
}

public enum ConnectionState: String, Sendable, Equatable {
    case idle
    case connecting
    case connected
    case reconnecting
    case disconnected
}

/// Strongly-typed Swift 6 representation of Matrix Agent SSE events.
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
    case error(sessionId: String, code: String, message: String, recoverable: Bool)
    case unknown(type: String)
}

// MARK: - OpenCode Question Forms (aligned with the Web transcript cards)

public struct FormOption: Codable, Sendable, Equatable {
    public let value: String
    public let label: String
    public let description: String?

    public init(value: String, label: String, description: String? = nil) {
        self.value = value
        self.label = label
        self.description = description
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

public struct FormField: Codable, Sendable, Equatable {
    public let key: String
    public let type: String
    public let title: String?
    public let description: String?
    public let required: Bool?
    public let hidden: Bool?
    public let placeholder: String?
    public let url: String?
    public let `default`: FormAnswerValue?
    public let options: [FormOption]?

    private enum CodingKeys: String, CodingKey {
        case key, type, title, description, required, hidden, placeholder, url
        case `default` = "default"
        case options
    }
}

public struct FormRequest: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let sessionId: String
    public let title: String
    public let fields: [FormField]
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

// MARK: - Mastra Native Capabilities (Memory, Workflows, RAG)

public struct MemorySearchHit: Codable, Sendable, Identifiable, Equatable {
    public let id: String
    public let kind: String
    public let sourceMode: String
    public let content: String
    public let importance: Double
    public let similarity: Double?
    public let createdAt: String
}

public struct WorkflowSummary: Codable, Sendable, Identifiable, Equatable {
    public let id: String
    public let name: String
    public let description: String
    public let supportsSuspendResume: Bool
}

public struct WorkflowSuspendPayload: Codable, Sendable, Equatable {
    public let message: String?
    public let suggestedTitle: String?
    public let briefingPreview: String?
}

public struct WorkflowRunOutput: Codable, Sendable, Equatable {
    public let savedToNotes: Bool?
    public let savedToMemory: Bool?
    public let title: String?
    public let briefingMarkdown: String?
    public let reportMarkdown: String?
}

public struct WorkflowRunResult: Codable, Sendable, Equatable {
    public let runId: String
    public let workflowId: String
    public let status: String
    public let suspendedSteps: [[String]]?
    public let suspendPayload: WorkflowSuspendPayload?
    public let result: WorkflowRunOutput?
    public let error: String?
}

public struct RagStats: Codable, Sendable, Equatable {
    public let documentCount: Int
    public let chunkCount: Int

    public init(documentCount: Int = 0, chunkCount: Int = 0) {
        self.documentCount = documentCount
        self.chunkCount = chunkCount
    }
}

public struct RagDocumentSummary: Codable, Sendable, Identifiable, Equatable {
    public let id: String
    public let source: String
    public let title: String
    public let docType: String
    public let contentHash: String
    public let chunkCount: Int
    public let createdAt: String
    public let updatedAt: String
}

public struct RagSearchHit: Codable, Sendable, Identifiable, Equatable {
    public var id: String { chunkId }
    public let chunkId: String
    public let documentId: String
    public let source: String
    public let title: String
    public let docType: String
    public let chunkIndex: Int
    public let content: String
    public let similarity: Double
}

public struct RagIngestPathResult: Codable, Sendable, Equatable {
    public let targetPath: String
    public let indexedCount: Int
    public let skippedCount: Int
    public let failedCount: Int
    public let totalChunks: Int
}

public struct RagIngestTextResult: Codable, Sendable, Equatable {
    public let document: RagDocumentSummary
    public let skipped: Bool
    public let chunkCount: Int
}

public struct SpecialistAgentInfo: Codable, Sendable, Identifiable, Equatable {
    public let id: String
    public let name: String
    public let role: String
    public let capabilities: [String]
}

public struct EvalScores: Codable, Sendable, Equatable {
    public let relevancy: Double
    public let completeness: Double
    public let safety: Double
    public let faithfulness: Double?
    public let overall: Double
}

public struct EvalRunRecord: Codable, Sendable, Identifiable, Equatable {
    public let id: String
    public let source: String
    public let sessionId: String?
    public let modelId: String?
    public let inputPreview: String
    public let outputPreview: String
    public let scores: EvalScores
    public let createdAt: String
}

public struct EvalAverages: Codable, Sendable, Equatable {
    public let relevancy: Double
    public let completeness: Double
    public let safety: Double
    public let overall: Double
}

public struct EvalSummary: Codable, Sendable, Equatable {
    public let totalRuns: Int
    public let averages: EvalAverages
    public let recent: [EvalRunRecord]
}

public struct AgentNetworkRunResult: Codable, Sendable, Equatable {
    public let networkName: String
    public let traceId: String
    public let modelId: String
    public let durationMs: Int
    public let finalAnswer: String
    public let delegatedAgents: [String]
    public let interactionSummary: String
    public let evaluation: EvalRunRecord
}

public struct TelemetrySpanRecord: Codable, Sendable, Identifiable, Equatable {
    public var id: String { "\(traceId)-\(spanId)" }
    public let traceId: String
    public let spanId: String
    public let name: String
    public let status: String
    public let startTime: String
    public let durationMs: Int
    public let errorMessage: String?
}

public struct TelemetrySummary: Codable, Sendable, Equatable {
    public let serviceName: String
    public let otelEnabled: Bool
    public let otlpEndpoint: String?
    public let totalSpans: Int
    public let errorCount: Int
    public let avgDurationMs: Int
}

public struct ActiveStreamToolSnapshot: Codable, Sendable, Equatable {
    public let callId: String
    public let engine: EngineKind
    public let toolName: String
    public let status: String
    public let startedAt: String
    public let completedAt: String?
}

public struct ActiveStreamSnapshot: Codable, Sendable, Equatable {
    public let sessionId: String
    public let messageId: String
    public let engine: EngineKind
    public let modelId: String?
    public let content: String
    public let reasoning: String
    public let tools: [ActiveStreamToolSnapshot]
    public let parts: [TranscriptPart]?
    public let diffs: [CodeDiffPayload]
    public let startedAt: String
    public let updatedAt: String
}
