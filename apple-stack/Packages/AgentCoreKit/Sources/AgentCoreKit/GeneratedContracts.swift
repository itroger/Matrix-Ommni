// AUTO-GENERATED FILE — DO NOT EDIT.
// Source of truth: contracts/schemas/*.json
// Regenerate with: bun contracts/codegen/generate.ts
//
// Depends on the handwritten layer in Contracts.swift for:
//   JSONValue / FormAnswerValue (tolerant JSON decoding helpers),
//   the OmniSSEEvent enum + decoding, and pure client-side logic.

import Foundation

public enum ApprovalRiskLevel: String, Codable, Hashable, Sendable, CaseIterable {
    case low
    case medium
    case high
    case critical
}

public enum ApprovalStatus: String, Codable, Hashable, Sendable, CaseIterable {
    case pending
    case approved
    case denied
    case expired
}

public enum ApprovalDecision: String, Codable, Hashable, Sendable, CaseIterable {
    case approveOnce = "approve_once"
    case approveSession = "approve_session"
    case deny
}

public struct ApprovalRequest: Codable, Hashable, Sendable, Equatable, Identifiable {
    public let id: String
    public let sessionId: String
    public let engine: String
    public let toolName: String
    public let riskLevel: ApprovalRiskLevel
    public let summary: String
    public let payload: [String: JSONValue]
    public let status: ApprovalStatus
    public let decidedByPlatform: String?
    public let reason: String?
    public let expiresAt: String?
    public let createdAt: String
    public let decidedAt: String?

    public init(
        id: String,
        sessionId: String,
        engine: String,
        toolName: String,
        riskLevel: ApprovalRiskLevel,
        summary: String,
        payload: [String: JSONValue],
        status: ApprovalStatus,
        decidedByPlatform: String? = nil,
        reason: String? = nil,
        expiresAt: String? = nil,
        createdAt: String,
        decidedAt: String? = nil
    ) {
        self.id = id
        self.sessionId = sessionId
        self.engine = engine
        self.toolName = toolName
        self.riskLevel = riskLevel
        self.summary = summary
        self.payload = payload
        self.status = status
        self.decidedByPlatform = decidedByPlatform
        self.reason = reason
        self.expiresAt = expiresAt
        self.createdAt = createdAt
        self.decidedAt = decidedAt
    }
}

public struct ApprovalDecisionRequest: Codable, Hashable, Sendable, Equatable {
    public let decision: ApprovalDecision
    public let platform: ClientPlatform
    public let reason: String?

    public init(
        decision: ApprovalDecision,
        platform: ClientPlatform,
        reason: String? = nil
    ) {
        self.decision = decision
        self.platform = platform
        self.reason = reason
    }
}

public struct PendingApprovalsResponse: Codable, Hashable, Sendable, Equatable {
    public let approvals: [ApprovalRequest]

    public init(
        approvals: [ApprovalRequest]
    ) {
        self.approvals = approvals
    }
}

public struct ApprovalDecisionResponse: Codable, Hashable, Sendable, Equatable {
    public let approval: ApprovalRequest

    public init(
        approval: ApprovalRequest
    ) {
        self.approval = approval
    }
}

public enum TurnMode: String, Codable, Hashable, Sendable, CaseIterable {
    case chat
    case code
    case image
}

/// chat = Mastra assistant engine; code = OpenCode V2 coding engine
public enum InteractionMode: String, Codable, Hashable, Sendable, CaseIterable {
    case chat
    case code
}

public enum ClientPlatform: String, Codable, Hashable, Sendable, CaseIterable {
    case cli
    case web
    case macos
    case ios
}

/// Explicit model routing tier (local MLX or DeepSeek cloud). Defaults to local everywhere; cloud-fast is only used when explicitly selected.
public enum ModelTier: String, Codable, Hashable, Sendable, CaseIterable {
    case local
    case cloudFast = "cloud-fast"
}

public enum MessageRole: String, Codable, Hashable, Sendable, CaseIterable {
    case system
    case user
    case assistant
    case tool
}

public enum EngineKind: String, Codable, Hashable, Sendable, CaseIterable {
    case mastra
    case opencode
}

public struct Session: Codable, Hashable, Sendable, Equatable, Identifiable {
    public let id: String
    public let mode: InteractionMode
    public let title: String
    public let workspacePath: String?
    public let mastraThreadId: String?
    public let opencodeSessionId: String?
    public let modelTier: ModelTier
    public let createdAt: String
    public let updatedAt: String

    public init(
        id: String,
        mode: InteractionMode,
        title: String,
        workspacePath: String? = nil,
        mastraThreadId: String? = nil,
        opencodeSessionId: String? = nil,
        modelTier: ModelTier,
        createdAt: String,
        updatedAt: String
    ) {
        self.id = id
        self.mode = mode
        self.title = title
        self.workspacePath = workspacePath
        self.mastraThreadId = mastraThreadId
        self.opencodeSessionId = opencodeSessionId
        self.modelTier = modelTier
        self.createdAt = createdAt
        self.updatedAt = updatedAt
    }
}

public struct MessageError: Codable, Hashable, Sendable, Equatable {
    public let type: String?
    public let message: String?

    public init(
        type: String? = nil,
        message: String? = nil
    ) {
        self.type = type
        self.message = message
    }
}

/// Open object: unknown extra keys are preserved (TS passthrough, Swift ignores extras).
public struct MessageMetadata: Codable, Hashable, Sendable, Equatable {
    public let modelId: String?
    public let diffs: [CodeDiffPayload]?
    public let parts: [TranscriptPart]?
    public let finish: String?
    public let interrupted: Bool?
    public let error: MessageError?

    public init(
        modelId: String? = nil,
        diffs: [CodeDiffPayload]? = nil,
        parts: [TranscriptPart]? = nil,
        finish: String? = nil,
        interrupted: Bool? = nil,
        error: MessageError? = nil
    ) {
        self.modelId = modelId
        self.diffs = diffs
        self.parts = parts
        self.finish = finish
        self.interrupted = interrupted
        self.error = error
    }
}

public struct Message: Codable, Hashable, Sendable, Equatable, Identifiable {
    public let id: String
    public let sessionId: String
    public let role: MessageRole
    public let mode: InteractionMode
    public let content: String
    public let platform: ClientPlatform?
    public let metadata: MessageMetadata?
    public let createdAt: String

    public init(
        id: String,
        sessionId: String,
        role: MessageRole,
        mode: InteractionMode,
        content: String,
        platform: ClientPlatform? = nil,
        metadata: MessageMetadata? = nil,
        createdAt: String
    ) {
        self.id = id
        self.sessionId = sessionId
        self.role = role
        self.mode = mode
        self.content = content
        self.platform = platform
        self.metadata = metadata
        self.createdAt = createdAt
    }
}

public struct PromptContext: Codable, Hashable, Sendable, Equatable {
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

public struct ChatAttachment: Codable, Hashable, Sendable, Equatable {
    public let name: String
    public let mime: String
    /// Base64 payload (no data: prefix).

    public let data: String
    public let size: Int?

    public init(
        name: String,
        mime: String,
        data: String,
        size: Int? = nil
    ) {
        self.name = name
        self.mime = mime
        self.data = data
        self.size = size
    }
}

public struct SendMessageRequest: Codable, Hashable, Sendable, Equatable {
    public let turnMode: TurnMode?
    public let content: String
    public let platform: ClientPlatform
    public let modelTier: ModelTier?
    /// Explicit MLX model id when `modelTier` is `local` (e.g. the 26B vs E4B).

    public let localModelId: String?
    /// Explicit cloud model id (DeepSeek catalog) when `modelTier` is `cloud-fast`. Falls back to the configured default when omitted or unknown.

    public let cloudModelId: String?
    public let context: PromptContext?
    public let attachments: [ChatAttachment]?
    /// Optional client-generated idempotency key to prevent duplicate messages on network retry.

    public let clientRequestId: String?

    public init(
        turnMode: TurnMode? = nil,
        content: String,
        platform: ClientPlatform = .cli,
        modelTier: ModelTier? = nil,
        localModelId: String? = nil,
        cloudModelId: String? = nil,
        context: PromptContext? = nil,
        attachments: [ChatAttachment]? = nil,
        clientRequestId: String? = nil
    ) {
        self.turnMode = turnMode
        self.content = content
        self.platform = platform
        self.modelTier = modelTier
        self.localModelId = localModelId
        self.cloudModelId = cloudModelId
        self.context = context
        self.attachments = attachments
        self.clientRequestId = clientRequestId
    }
}

public struct CreateSessionRequest: Codable, Hashable, Sendable, Equatable {
    public let mode: InteractionMode
    public let title: String?
    public let workspacePath: String?
    public let modelTier: ModelTier

    public init(
        mode: InteractionMode = .chat,
        title: String? = nil,
        workspacePath: String? = nil,
        modelTier: ModelTier = .local
    ) {
        self.mode = mode
        self.title = title
        self.workspacePath = workspacePath
        self.modelTier = modelTier
    }
}

public struct SwitchModeRequest: Codable, Hashable, Sendable, Equatable {
    public let mode: InteractionMode
    public let workspacePath: String?
    public let syncMemory: Bool

    public init(
        mode: InteractionMode,
        workspacePath: String? = nil,
        syncMemory: Bool = true
    ) {
        self.mode = mode
        self.workspacePath = workspacePath
        self.syncMemory = syncMemory
    }
}

public struct UpdateSessionRequest: Codable, Hashable, Sendable, Equatable {
    public let title: String?
    public let workspacePath: String?

    public init(
        title: String? = nil,
        workspacePath: String? = nil
    ) {
        self.title = title
        self.workspacePath = workspacePath
    }
}

public struct TruncateSessionRequest: Codable, Hashable, Sendable, Equatable {
    public let deleteCount: Int?
    public let restoreFiles: Bool?

    public init(
        deleteCount: Int? = nil,
        restoreFiles: Bool? = nil
    ) {
        self.deleteCount = deleteCount
        self.restoreFiles = restoreFiles
    }
}

public struct FormReplyRequest: Codable, Hashable, Sendable, Equatable {
    public let answer: [String: FormAnswerValue]

    public init(
        answer: [String: FormAnswerValue]
    ) {
        self.answer = answer
    }
}

public struct CancelFormRequest: Codable, Hashable, Sendable, Equatable {
    public let message: String?

    public init(
        message: String? = nil
    ) {
        self.message = message
    }
}

public struct OpenCodeFsWriteRequest: Codable, Hashable, Sendable, Equatable {
    public let workspace: String?
    /// Session that owns the approval request for this workspace write.

    public let sessionId: String?
    public let path: String
    public let content: String
    public let encoding: String

    public init(
        workspace: String? = nil,
        sessionId: String? = nil,
        path: String,
        content: String,
        encoding: String = "utf8"
    ) {
        self.workspace = workspace
        self.sessionId = sessionId
        self.path = path
        self.content = content
        self.encoding = encoding
    }
}

public struct RemoteRevertResult: Codable, Hashable, Sendable, Equatable {
    public let reverted: Bool
    public let error: String?

    public init(
        reverted: Bool,
        error: String? = nil
    ) {
        self.reverted = reverted
        self.error = error
    }
}

public struct SessionsResponse: Codable, Hashable, Sendable, Equatable {
    public let sessions: [Session]

    public init(
        sessions: [Session]
    ) {
        self.sessions = sessions
    }
}

public struct SessionResponse: Codable, Hashable, Sendable, Equatable {
    public let session: Session

    public init(
        session: Session
    ) {
        self.session = session
    }
}

public struct SessionDetailResponse: Codable, Hashable, Sendable, Equatable {
    public let session: Session
    public let messages: [Message]
    public let activeStream: ActiveStreamSnapshot?
    public let queuedTurns: [QueuedTurnSnapshot]?

    public init(
        session: Session,
        messages: [Message],
        activeStream: ActiveStreamSnapshot? = nil,
        queuedTurns: [QueuedTurnSnapshot]? = nil
    ) {
        self.session = session
        self.messages = messages
        self.activeStream = activeStream
        self.queuedTurns = queuedTurns
    }
}

public struct SendMessageResponse: Codable, Hashable, Sendable, Equatable {
    public let accepted: Bool
    public let messageId: String
    public let mode: InteractionMode?
    public let deduplicated: Bool?

    public init(
        accepted: Bool,
        messageId: String,
        mode: InteractionMode? = nil,
        deduplicated: Bool? = nil
    ) {
        self.accepted = accepted
        self.messageId = messageId
        self.mode = mode
        self.deduplicated = deduplicated
    }
}

public struct DeleteSessionResponse: Codable, Hashable, Sendable, Equatable {
    public let deleted: Bool
    public let sessionId: String

    public init(
        deleted: Bool,
        sessionId: String
    ) {
        self.deleted = deleted
        self.sessionId = sessionId
    }
}

public struct AbortRequest: Codable, Hashable, Sendable, Equatable {
    public let messageId: String?

    public init(
        messageId: String? = nil
    ) {
        self.messageId = messageId
    }
}

public struct AbortSessionResponse: Codable, Hashable, Sendable, Equatable {
    public let aborted: Bool

    public init(
        aborted: Bool
    ) {
        self.aborted = aborted
    }
}

public struct TruncateSessionResponse: Codable, Hashable, Sendable, Equatable {
    public let deletedCount: Int
    public let remainingCount: Int
    public let remoteRevert: RemoteRevertResult?

    public init(
        deletedCount: Int,
        remainingCount: Int,
        remoteRevert: RemoteRevertResult? = nil
    ) {
        self.deletedCount = deletedCount
        self.remainingCount = remainingCount
        self.remoteRevert = remoteRevert
    }
}

public struct FormsResponse: Codable, Hashable, Sendable, Equatable {
    public let forms: [FormRequest]

    public init(
        forms: [FormRequest]
    ) {
        self.forms = forms
    }
}

public enum RagDocType: String, Codable, Hashable, Sendable, CaseIterable {
    case markdown
    case text
    case json
    case html
}

public enum RagQueryMode: String, Codable, Hashable, Sendable, CaseIterable {
    case hybrid
    case graph
}

/// LLM-based metadata extraction options passed to @mastra/rag MDocument.chunk({ extract }).
public struct RagExtractConfig: Codable, Hashable, Sendable, Equatable {
    public let title: Bool?
    public let summary: Bool?
    public let keywords: Bool?
    public let questions: Bool?
    public let keywordsCount: Int?
    public let questionsCount: Int?
    public let modelTier: ModelTier?

    public init(
        title: Bool? = nil,
        summary: Bool? = nil,
        keywords: Bool? = nil,
        questions: Bool? = nil,
        keywordsCount: Int? = nil,
        questionsCount: Int? = nil,
        modelTier: ModelTier? = nil
    ) {
        self.title = title
        self.summary = summary
        self.keywords = keywords
        self.questions = questions
        self.keywordsCount = keywordsCount
        self.questionsCount = questionsCount
        self.modelTier = modelTier
    }
}

/// Relative weights for @mastra/rag rerank() scoring (semantic LLM, vector similarity, original rank position).
public struct RagRerankWeights: Codable, Hashable, Sendable, Equatable {
    public let semantic: Double?
    public let vector: Double?
    public let position: Double?

    public init(
        semantic: Double? = nil,
        vector: Double? = nil,
        position: Double? = nil
    ) {
        self.semantic = semantic
        self.vector = vector
        self.position = position
    }
}

public struct UpsertWorkingMemoryRequest: Codable, Hashable, Sendable, Equatable {
    public let content: String

    public init(
        content: String
    ) {
        self.content = content
    }
}

/// Cross-field rules (path-or-content, overlap < chunkSize) are enforced by the handwritten TS wrapper on top of this generated base.
public struct RagIngestRequest: Codable, Hashable, Sendable, Equatable {
    public let path: String?
    public let recursive: Bool?
    /// Cap matches the engine clamp (1..300) in MatrixRagEngine.ingestPath.

    public let maxFiles: Int?
    /// Missing/blank titles fall back to "Untitled Note" in the route.

    public let title: String?
    public let content: String?
    public let source: String?
    public let docType: RagDocType?
    /// Default 700 in the engine; bounded to keep chunk counts sane.

    public let chunkSize: Int?
    public let overlap: Int?
    public let metadata: [String: JSONValue]?
    public let extract: RagExtractConfig?
    public let force: Bool?

    public init(
        path: String? = nil,
        recursive: Bool? = nil,
        maxFiles: Int? = nil,
        title: String? = nil,
        content: String? = nil,
        source: String? = nil,
        docType: RagDocType? = nil,
        chunkSize: Int? = nil,
        overlap: Int? = nil,
        metadata: [String: JSONValue]? = nil,
        extract: RagExtractConfig? = nil,
        force: Bool? = nil
    ) {
        self.path = path
        self.recursive = recursive
        self.maxFiles = maxFiles
        self.title = title
        self.content = content
        self.source = source
        self.docType = docType
        self.chunkSize = chunkSize
        self.overlap = overlap
        self.metadata = metadata
        self.extract = extract
        self.force = force
    }
}

public struct RagQueryRequest: Codable, Hashable, Sendable, Equatable {
    public let query: String
    /// Cap matches the engine clamp (1..30) in searchRagChunks.

    public let topK: Int?
    public let minSimilarity: Double?
    public let sourcePrefix: String?
    public let mode: RagQueryMode?
    public let rerank: Bool?
    public let rerankWeights: RagRerankWeights?
    public let randomWalkSteps: Int?
    public let restartProb: Double?
    public let graphThreshold: Double?
    public let modelTier: ModelTier?

    public init(
        query: String,
        topK: Int? = nil,
        minSimilarity: Double? = nil,
        sourcePrefix: String? = nil,
        mode: RagQueryMode? = nil,
        rerank: Bool? = nil,
        rerankWeights: RagRerankWeights? = nil,
        randomWalkSteps: Int? = nil,
        restartProb: Double? = nil,
        graphThreshold: Double? = nil,
        modelTier: ModelTier? = nil
    ) {
        self.query = query
        self.topK = topK
        self.minSimilarity = minSimilarity
        self.sourcePrefix = sourcePrefix
        self.mode = mode
        self.rerank = rerank
        self.rerankWeights = rerankWeights
        self.randomWalkSteps = randomWalkSteps
        self.restartProb = restartProb
        self.graphThreshold = graphThreshold
        self.modelTier = modelTier
    }
}

public struct NetworkRunRequest: Codable, Hashable, Sendable, Equatable {
    public let task: String
    public let modelTier: ModelTier?

    public init(
        task: String,
        modelTier: ModelTier? = nil
    ) {
        self.task = task
        self.modelTier = modelTier
    }
}

public enum EvalMetricName: String, Codable, Hashable, Sendable, CaseIterable {
    case relevancy
    case faithfulness
    case hallucination
    case bias
    case toxicity
    case toneconsistency = "toneConsistency"
    case summarization
    case completeness
}

public struct EvalsRunRequest: Codable, Hashable, Sendable, Equatable {
    public let input: String
    public let output: String
    public let context: String?
    public let sourceText: String?
    public let referenceTone: String?
    public let modelId: String?
    public let metrics: [EvalMetricName]?

    public init(
        input: String,
        output: String,
        context: String? = nil,
        sourceText: String? = nil,
        referenceTone: String? = nil,
        modelId: String? = nil,
        metrics: [EvalMetricName]? = nil
    ) {
        self.input = input
        self.output = output
        self.context = context
        self.sourceText = sourceText
        self.referenceTone = referenceTone
        self.modelId = modelId
        self.metrics = metrics
    }
}

public struct EvalDatasetItem: Codable, Hashable, Sendable, Equatable {
    public let id: String?
    public let input: String
    public let output: String
    public let context: String?
    public let sourceText: String?
    public let referenceTone: String?
    public let groundTruth: String?
    public let modelId: String?

    public init(
        id: String? = nil,
        input: String,
        output: String,
        context: String? = nil,
        sourceText: String? = nil,
        referenceTone: String? = nil,
        groundTruth: String? = nil,
        modelId: String? = nil
    ) {
        self.id = id
        self.input = input
        self.output = output
        self.context = context
        self.sourceText = sourceText
        self.referenceTone = referenceTone
        self.groundTruth = groundTruth
        self.modelId = modelId
    }
}

public struct EvalsBatchRequest: Codable, Hashable, Sendable, Equatable {
    public let datasetName: String?
    public let items: [EvalDatasetItem]
    public let metrics: [EvalMetricName]?
    public let concurrency: Int?
    public let thresholds: [String: JSONValue]?
    public let persist: Bool?

    public init(
        datasetName: String? = nil,
        items: [EvalDatasetItem],
        metrics: [EvalMetricName]? = nil,
        concurrency: Int? = nil,
        thresholds: [String: JSONValue]? = nil,
        persist: Bool? = nil
    ) {
        self.datasetName = datasetName
        self.items = items
        self.metrics = metrics
        self.concurrency = concurrency
        self.thresholds = thresholds
        self.persist = persist
    }
}

public struct MemorySearchContextMessage: Codable, Hashable, Sendable, Equatable, Identifiable {
    public let id: String
    public let role: String
    public let content: String
    public let createdAt: String

    public init(
        id: String,
        role: String,
        content: String,
        createdAt: String
    ) {
        self.id = id
        self.role = role
        self.content = content
        self.createdAt = createdAt
    }
}

public struct MemorySearchContext: Codable, Hashable, Sendable, Equatable {
    public let before: [MemorySearchContextMessage]?
    public let after: [MemorySearchContextMessage]?

    public init(
        before: [MemorySearchContextMessage]? = nil,
        after: [MemorySearchContextMessage]? = nil
    ) {
        self.before = before
        self.after = after
    }
}

public struct MemorySearchHit: Codable, Hashable, Sendable, Equatable, Identifiable {
    public let id: String
    public let role: String
    public let content: String
    public let createdAt: String
    public let threadId: String?
    public let threadTitle: String?
    public let context: MemorySearchContext?

    public init(
        id: String,
        role: String,
        content: String,
        createdAt: String,
        threadId: String? = nil,
        threadTitle: String? = nil,
        context: MemorySearchContext? = nil
    ) {
        self.id = id
        self.role = role
        self.content = content
        self.createdAt = createdAt
        self.threadId = threadId
        self.threadTitle = threadTitle
        self.context = context
    }
}

public struct WorkflowSummary: Codable, Hashable, Sendable, Equatable, Identifiable {
    public let id: String
    public let name: String
    public let description: String
    public let supportsSuspendResume: Bool
    public let controlFlow: [String]?
    public let tags: [String]?

    public init(
        id: String,
        name: String,
        description: String,
        supportsSuspendResume: Bool,
        controlFlow: [String]? = nil,
        tags: [String]? = nil
    ) {
        self.id = id
        self.name = name
        self.description = description
        self.supportsSuspendResume = supportsSuspendResume
        self.controlFlow = controlFlow
        self.tags = tags
    }
}

public struct WorkflowSuspendPayload: Codable, Hashable, Sendable, Equatable {
    public let message: String?
    public let suggestedTitle: String?
    public let briefingPreview: String?

    public init(
        message: String? = nil,
        suggestedTitle: String? = nil,
        briefingPreview: String? = nil
    ) {
        self.message = message
        self.suggestedTitle = suggestedTitle
        self.briefingPreview = briefingPreview
    }
}

public struct WorkflowRunOutput: Codable, Hashable, Sendable, Equatable {
    public let savedToNotes: Bool?
    public let savedToMemory: Bool?
    public let title: String?
    public let briefingMarkdown: String?
    public let reportMarkdown: String?
    public let workspacePath: String?
    public let auditMode: String?
    public let iterations: Int?
    public let approved: Bool?
    public let topic: String?
    public let findingsCount: Int?

    public init(
        savedToNotes: Bool? = nil,
        savedToMemory: Bool? = nil,
        title: String? = nil,
        briefingMarkdown: String? = nil,
        reportMarkdown: String? = nil,
        workspacePath: String? = nil,
        auditMode: String? = nil,
        iterations: Int? = nil,
        approved: Bool? = nil,
        topic: String? = nil,
        findingsCount: Int? = nil
    ) {
        self.savedToNotes = savedToNotes
        self.savedToMemory = savedToMemory
        self.title = title
        self.briefingMarkdown = briefingMarkdown
        self.reportMarkdown = reportMarkdown
        self.workspacePath = workspacePath
        self.auditMode = auditMode
        self.iterations = iterations
        self.approved = approved
        self.topic = topic
        self.findingsCount = findingsCount
    }
}

public struct WorkflowStreamEventEnvelope: Codable, Hashable, Sendable, Equatable {
    public let runId: String
    public let workflowId: String
    public let type: String
    public let stepId: String?
    public let status: String?
    public let timestamp: String
    public let payload: JSONValue?

    public init(
        runId: String,
        workflowId: String,
        type: String,
        stepId: String? = nil,
        status: String? = nil,
        timestamp: String,
        payload: JSONValue? = nil
    ) {
        self.runId = runId
        self.workflowId = workflowId
        self.type = type
        self.stepId = stepId
        self.status = status
        self.timestamp = timestamp
        self.payload = payload
    }
}

public struct WorkflowRunResult: Codable, Hashable, Sendable, Equatable {
    public let runId: String
    public let workflowId: String
    public let status: String
    public let suspendedSteps: [[String]]?
    public let suspendPayload: WorkflowSuspendPayload?
    public let result: WorkflowRunOutput?
    public let error: String?

    public init(
        runId: String,
        workflowId: String,
        status: String,
        suspendedSteps: [[String]]? = nil,
        suspendPayload: WorkflowSuspendPayload? = nil,
        result: WorkflowRunOutput? = nil,
        error: String? = nil
    ) {
        self.runId = runId
        self.workflowId = workflowId
        self.status = status
        self.suspendedSteps = suspendedSteps
        self.suspendPayload = suspendPayload
        self.result = result
        self.error = error
    }
}

public struct RagStats: Codable, Hashable, Sendable, Equatable {
    public let documentCount: Int
    public let chunkCount: Int

    public init(
        documentCount: Int = 0,
        chunkCount: Int = 0
    ) {
        self.documentCount = documentCount
        self.chunkCount = chunkCount
    }
}

public struct RagDocumentSummary: Codable, Hashable, Sendable, Equatable, Identifiable {
    public let id: String
    public let source: String
    public let title: String
    public let docType: String
    public let contentHash: String
    public let chunkCount: Int
    public let metadata: [String: JSONValue]
    public let createdAt: String
    public let updatedAt: String

    public init(
        id: String,
        source: String,
        title: String,
        docType: String,
        contentHash: String,
        chunkCount: Int,
        metadata: [String: JSONValue],
        createdAt: String,
        updatedAt: String
    ) {
        self.id = id
        self.source = source
        self.title = title
        self.docType = docType
        self.contentHash = contentHash
        self.chunkCount = chunkCount
        self.metadata = metadata
        self.createdAt = createdAt
        self.updatedAt = updatedAt
    }
}

public struct RagSearchHit: Codable, Hashable, Sendable, Equatable {
    public let chunkId: String
    public let documentId: String
    public let source: String
    public let title: String
    public let docType: String
    public let chunkIndex: Int
    public let content: String
    public let similarity: Double
    public let metadata: [String: JSONValue]

    public init(
        chunkId: String,
        documentId: String,
        source: String,
        title: String,
        docType: String,
        chunkIndex: Int,
        content: String,
        similarity: Double,
        metadata: [String: JSONValue]
    ) {
        self.chunkId = chunkId
        self.documentId = documentId
        self.source = source
        self.title = title
        self.docType = docType
        self.chunkIndex = chunkIndex
        self.content = content
        self.similarity = similarity
        self.metadata = metadata
    }
}

public enum RagIngestFileStatus: String, Codable, Hashable, Sendable, CaseIterable {
    case indexed
    case skipped
    case failed
}

public struct RagIngestFileEntry: Codable, Hashable, Sendable, Equatable {
    public let source: String
    public let title: String
    public let status: RagIngestFileStatus
    public let chunkCount: Int?
    public let error: String?

    public init(
        source: String,
        title: String,
        status: RagIngestFileStatus,
        chunkCount: Int? = nil,
        error: String? = nil
    ) {
        self.source = source
        self.title = title
        self.status = status
        self.chunkCount = chunkCount
        self.error = error
    }
}

public struct RagIngestPathResult: Codable, Hashable, Sendable, Equatable {
    public let targetPath: String
    public let indexedCount: Int
    public let skippedCount: Int
    public let failedCount: Int
    public let totalChunks: Int
    public let files: [RagIngestFileEntry]

    public init(
        targetPath: String,
        indexedCount: Int,
        skippedCount: Int,
        failedCount: Int,
        totalChunks: Int,
        files: [RagIngestFileEntry]
    ) {
        self.targetPath = targetPath
        self.indexedCount = indexedCount
        self.skippedCount = skippedCount
        self.failedCount = failedCount
        self.totalChunks = totalChunks
        self.files = files
    }
}

public struct RagIngestTextResult: Codable, Hashable, Sendable, Equatable {
    public let document: RagDocumentSummary
    public let skipped: Bool
    public let chunkCount: Int

    public init(
        document: RagDocumentSummary,
        skipped: Bool,
        chunkCount: Int
    ) {
        self.document = document
        self.skipped = skipped
        self.chunkCount = chunkCount
    }
}

public struct SpecialistAgentInfo: Codable, Hashable, Sendable, Equatable, Identifiable {
    public let id: String
    public let name: String
    public let role: String
    public let capabilities: [String]

    public init(
        id: String,
        name: String,
        role: String,
        capabilities: [String]
    ) {
        self.id = id
        self.name = name
        self.role = role
        self.capabilities = capabilities
    }
}

public struct EvalScores: Codable, Hashable, Sendable, Equatable {
    public let relevancy: Double
    public let completeness: Double
    public let safety: Double
    public let faithfulness: Double?
    public let hallucination: Double?
    public let bias: Double?
    public let toxicity: Double?
    public let toneConsistency: Double?
    public let summarization: Double?
    public let overall: Double

    public init(
        relevancy: Double,
        completeness: Double,
        safety: Double,
        faithfulness: Double? = nil,
        hallucination: Double? = nil,
        bias: Double? = nil,
        toxicity: Double? = nil,
        toneConsistency: Double? = nil,
        summarization: Double? = nil,
        overall: Double
    ) {
        self.relevancy = relevancy
        self.completeness = completeness
        self.safety = safety
        self.faithfulness = faithfulness
        self.hallucination = hallucination
        self.bias = bias
        self.toxicity = toxicity
        self.toneConsistency = toneConsistency
        self.summarization = summarization
        self.overall = overall
    }
}

public struct EvalRunRecord: Codable, Hashable, Sendable, Equatable, Identifiable {
    public let id: String
    public let source: String
    public let sessionId: String?
    public let modelId: String?
    public let inputPreview: String
    public let outputPreview: String
    public let scores: EvalScores
    public let createdAt: String

    public init(
        id: String,
        source: String,
        sessionId: String? = nil,
        modelId: String? = nil,
        inputPreview: String,
        outputPreview: String,
        scores: EvalScores,
        createdAt: String
    ) {
        self.id = id
        self.source = source
        self.sessionId = sessionId
        self.modelId = modelId
        self.inputPreview = inputPreview
        self.outputPreview = outputPreview
        self.scores = scores
        self.createdAt = createdAt
    }
}

public struct EvalAverages: Codable, Hashable, Sendable, Equatable {
    public let relevancy: Double
    public let completeness: Double
    public let safety: Double
    public let faithfulness: Double?
    public let hallucination: Double?
    public let bias: Double?
    public let toxicity: Double?
    public let toneConsistency: Double?
    public let summarization: Double?
    public let overall: Double

    public init(
        relevancy: Double,
        completeness: Double,
        safety: Double,
        faithfulness: Double? = nil,
        hallucination: Double? = nil,
        bias: Double? = nil,
        toxicity: Double? = nil,
        toneConsistency: Double? = nil,
        summarization: Double? = nil,
        overall: Double
    ) {
        self.relevancy = relevancy
        self.completeness = completeness
        self.safety = safety
        self.faithfulness = faithfulness
        self.hallucination = hallucination
        self.bias = bias
        self.toxicity = toxicity
        self.toneConsistency = toneConsistency
        self.summarization = summarization
        self.overall = overall
    }
}

public struct EvalSummary: Codable, Hashable, Sendable, Equatable {
    public let totalRuns: Int
    public let averages: EvalAverages
    public let recent: [EvalRunRecord]

    public init(
        totalRuns: Int,
        averages: EvalAverages,
        recent: [EvalRunRecord]
    ) {
        self.totalRuns = totalRuns
        self.averages = averages
        self.recent = recent
    }
}

public struct EvalMetricInfo: Codable, Hashable, Sendable, Equatable, Identifiable {
    public let id: EvalMetricName
    public let name: String
    public let kind: String
    public let polarity: String
    public let description: String

    public init(
        id: EvalMetricName,
        name: String,
        kind: String,
        polarity: String,
        description: String
    ) {
        self.id = id
        self.name = name
        self.kind = kind
        self.polarity = polarity
        self.description = description
    }
}

public struct EvalBatchThresholdResult: Codable, Hashable, Sendable, Equatable {
    public let metric: String
    public let averageScore: Double
    public let threshold: Double
    public let polarity: String
    public let passed: Bool

    public init(
        metric: String,
        averageScore: Double,
        threshold: Double,
        polarity: String,
        passed: Bool
    ) {
        self.metric = metric
        self.averageScore = averageScore
        self.threshold = threshold
        self.polarity = polarity
        self.passed = passed
    }
}

public struct EvalBatchItemResult: Codable, Hashable, Sendable, Equatable {
    public let itemId: String
    public let index: Int
    public let status: String
    public let evaluation: EvalRunRecord?
    public let error: String?

    public init(
        itemId: String,
        index: Int,
        status: String,
        evaluation: EvalRunRecord? = nil,
        error: String? = nil
    ) {
        self.itemId = itemId
        self.index = index
        self.status = status
        self.evaluation = evaluation
        self.error = error
    }
}

public struct EvalBatchResult: Codable, Hashable, Sendable, Equatable {
    public let runId: String
    public let datasetName: String
    public let totalItems: Int
    public let completedItems: Int
    public let failedItems: Int
    public let durationMs: Int
    public let verdict: String
    public let averages: EvalAverages
    public let thresholdResults: [EvalBatchThresholdResult]?
    public let items: [EvalBatchItemResult]

    public init(
        runId: String,
        datasetName: String,
        totalItems: Int,
        completedItems: Int,
        failedItems: Int,
        durationMs: Int,
        verdict: String,
        averages: EvalAverages,
        thresholdResults: [EvalBatchThresholdResult]? = nil,
        items: [EvalBatchItemResult]
    ) {
        self.runId = runId
        self.datasetName = datasetName
        self.totalItems = totalItems
        self.completedItems = completedItems
        self.failedItems = failedItems
        self.durationMs = durationMs
        self.verdict = verdict
        self.averages = averages
        self.thresholdResults = thresholdResults
        self.items = items
    }
}

public struct NetworkInteractionEntry: Codable, Hashable, Sendable, Equatable {
    public let input: String
    public let output: String
    public let timestamp: String

    public init(
        input: String,
        output: String,
        timestamp: String
    ) {
        self.input = input
        self.output = output
        self.timestamp = timestamp
    }
}

public struct AgentNetworkRunResult: Codable, Hashable, Sendable, Equatable {
    public let networkName: String
    public let traceId: String
    public let modelId: String
    public let durationMs: Int
    public let finalAnswer: String
    public let delegatedAgents: [String]
    public let interactionHistory: [String: JSONValue]
    public let interactionSummary: String
    public let evaluation: EvalRunRecord

    public init(
        networkName: String,
        traceId: String,
        modelId: String,
        durationMs: Int,
        finalAnswer: String,
        delegatedAgents: [String],
        interactionHistory: [String: JSONValue],
        interactionSummary: String,
        evaluation: EvalRunRecord
    ) {
        self.networkName = networkName
        self.traceId = traceId
        self.modelId = modelId
        self.durationMs = durationMs
        self.finalAnswer = finalAnswer
        self.delegatedAgents = delegatedAgents
        self.interactionHistory = interactionHistory
        self.interactionSummary = interactionSummary
        self.evaluation = evaluation
    }
}

public struct TelemetrySpanRecord: Codable, Hashable, Sendable, Equatable {
    public let traceId: String
    public let spanId: String
    public let parentSpanId: String?
    public let name: String
    public let spanType: String
    public let status: String
    public let startedAt: String
    public let endedAt: String
    public let durationMs: Double
    public let entityType: String?
    public let entityId: String?
    public let entityName: String?
    public let threadId: String?
    public let runId: String?
    public let sessionId: String?
    public let serviceName: String?
    public let model: String?
    public let provider: String?
    public let inputPreview: String?
    public let outputPreview: String?
    public let errorPreview: String?
    public let timeToFirstTokenMs: Double?

    public init(
        traceId: String,
        spanId: String,
        parentSpanId: String? = nil,
        name: String,
        spanType: String,
        status: String,
        startedAt: String,
        endedAt: String,
        durationMs: Double,
        entityType: String? = nil,
        entityId: String? = nil,
        entityName: String? = nil,
        threadId: String? = nil,
        runId: String? = nil,
        sessionId: String? = nil,
        serviceName: String? = nil,
        model: String? = nil,
        provider: String? = nil,
        inputPreview: String? = nil,
        outputPreview: String? = nil,
        errorPreview: String? = nil,
        timeToFirstTokenMs: Double? = nil
    ) {
        self.traceId = traceId
        self.spanId = spanId
        self.parentSpanId = parentSpanId
        self.name = name
        self.spanType = spanType
        self.status = status
        self.startedAt = startedAt
        self.endedAt = endedAt
        self.durationMs = durationMs
        self.entityType = entityType
        self.entityId = entityId
        self.entityName = entityName
        self.threadId = threadId
        self.runId = runId
        self.sessionId = sessionId
        self.serviceName = serviceName
        self.model = model
        self.provider = provider
        self.inputPreview = inputPreview
        self.outputPreview = outputPreview
        self.errorPreview = errorPreview
        self.timeToFirstTokenMs = timeToFirstTokenMs
    }
}

public struct TelemetryOperationStats: Codable, Hashable, Sendable, Equatable {
    public let count: Int
    public let avgDurationMs: Int
    public let errorCount: Int

    public init(
        count: Int,
        avgDurationMs: Int,
        errorCount: Int
    ) {
        self.count = count
        self.avgDurationMs = avgDurationMs
        self.errorCount = errorCount
    }
}

public struct TelemetrySummary: Codable, Hashable, Sendable, Equatable {
    public let serviceName: String
    public let otelEnabled: Bool
    /// Null when OBSERVABILITY_OTLP_ENDPOINT is unset (spans stay local).

    public let otlpEndpoint: String?
    public let totalSpans: Int
    public let errorCount: Int
    public let avgDurationMs: Int
    public let byOperation: [String: JSONValue]

    public init(
        serviceName: String,
        otelEnabled: Bool,
        otlpEndpoint: String? = nil,
        totalSpans: Int,
        errorCount: Int,
        avgDurationMs: Int,
        byOperation: [String: JSONValue]
    ) {
        self.serviceName = serviceName
        self.otelEnabled = otelEnabled
        self.otlpEndpoint = otlpEndpoint
        self.totalSpans = totalSpans
        self.errorCount = errorCount
        self.avgDurationMs = avgDurationMs
        self.byOperation = byOperation
    }
}

public struct VoiceSpeaker: Codable, Hashable, Sendable, Equatable {
    public let voiceId: String
    public let name: String?
    public let language: String?
    public let provider: String?

    public init(
        voiceId: String,
        name: String? = nil,
        language: String? = nil,
        provider: String? = nil
    ) {
        self.voiceId = voiceId
        self.name = name
        self.language = language
        self.provider = provider
    }
}

public struct VoiceProviderInfo: Codable, Hashable, Sendable, Equatable {
    public let enabled: Bool
    public let provider: String
    public let model: String?
    public let endpoint: String?

    public init(
        enabled: Bool,
        provider: String,
        model: String? = nil,
        endpoint: String? = nil
    ) {
        self.enabled = enabled
        self.provider = provider
        self.model = model
        self.endpoint = endpoint
    }
}

public struct VoiceRealtimeInfo: Codable, Hashable, Sendable, Equatable {
    public let enabled: Bool
    public let mode: String
    public let provider: String
    public let model: String?
    public let wsPath: String

    public init(
        enabled: Bool,
        mode: String,
        provider: String,
        model: String? = nil,
        wsPath: String
    ) {
        self.enabled = enabled
        self.mode = mode
        self.provider = provider
        self.model = model
        self.wsPath = wsPath
    }
}

public struct VoiceStatus: Codable, Hashable, Sendable, Equatable {
    public let stt: VoiceProviderInfo
    public let tts: VoiceProviderInfo
    public let realtime: VoiceRealtimeInfo
    public let defaultSpeaker: String
    public let speakers: [VoiceSpeaker]

    public init(
        stt: VoiceProviderInfo,
        tts: VoiceProviderInfo,
        realtime: VoiceRealtimeInfo,
        defaultSpeaker: String,
        speakers: [VoiceSpeaker]
    ) {
        self.stt = stt
        self.tts = tts
        self.realtime = realtime
        self.defaultSpeaker = defaultSpeaker
        self.speakers = speakers
    }
}

public struct VoiceTtsRequest: Codable, Hashable, Sendable, Equatable {
    public let text: String
    public let speaker: String?
    public let format: String?
    public let speed: Double?

    public init(
        text: String,
        speaker: String? = nil,
        format: String? = nil,
        speed: Double? = nil
    ) {
        self.text = text
        self.speaker = speaker
        self.format = format
        self.speed = speed
    }
}

public struct VoiceSttResult: Codable, Hashable, Sendable, Equatable {
    public let text: String
    public let language: String?
    public let provider: String
    public let model: String
    public let durationMs: Int

    public init(
        text: String,
        language: String? = nil,
        provider: String,
        model: String,
        durationMs: Int
    ) {
        self.text = text
        self.language = language
        self.provider = provider
        self.model = model
        self.durationMs = durationMs
    }
}

public struct RagIngestPathRequest: Codable, Hashable, Sendable, Equatable {
    public let path: String
    public let recursive: Bool?
    public let maxFiles: Int?
    public let extract: RagExtractConfig?
    public let force: Bool?

    public init(
        path: String,
        recursive: Bool? = nil,
        maxFiles: Int? = nil,
        extract: RagExtractConfig? = nil,
        force: Bool? = nil
    ) {
        self.path = path
        self.recursive = recursive
        self.maxFiles = maxFiles
        self.extract = extract
        self.force = force
    }
}

public struct RagIngestTextRequest: Codable, Hashable, Sendable, Equatable {
    public let title: String
    public let content: String
    public let source: String?
    public let docType: RagDocType?
    public let extract: RagExtractConfig?
    public let force: Bool?

    public init(
        title: String,
        content: String,
        source: String? = nil,
        docType: RagDocType? = nil,
        extract: RagExtractConfig? = nil,
        force: Bool? = nil
    ) {
        self.title = title
        self.content = content
        self.source = source
        self.docType = docType
        self.extract = extract
        self.force = force
    }
}

public struct RagDocumentsResponse: Codable, Hashable, Sendable, Equatable {
    public let stats: RagStats
    public let documents: [RagDocumentSummary]

    public init(
        stats: RagStats,
        documents: [RagDocumentSummary]
    ) {
        self.stats = stats
        self.documents = documents
    }
}

public struct RagQueryResponse: Codable, Hashable, Sendable, Equatable {
    public let query: String
    public let mode: RagQueryMode?
    public let reranked: Bool?
    public let count: Int
    public let results: [RagSearchHit]

    public init(
        query: String,
        mode: RagQueryMode? = nil,
        reranked: Bool? = nil,
        count: Int,
        results: [RagSearchHit]
    ) {
        self.query = query
        self.mode = mode
        self.reranked = reranked
        self.count = count
        self.results = results
    }
}

public struct DeleteRagDocumentResponse: Codable, Hashable, Sendable, Equatable, Identifiable {
    public let deleted: Bool
    public let id: String

    public init(
        deleted: Bool,
        id: String
    ) {
        self.deleted = deleted
        self.id = id
    }
}

public struct NetworkAgentsResponse: Codable, Hashable, Sendable, Equatable {
    public let networkName: String
    public let agents: [SpecialistAgentInfo]

    public init(
        networkName: String,
        agents: [SpecialistAgentInfo]
    ) {
        self.networkName = networkName
        self.agents = agents
    }
}

public struct VoiceTranscribeOptions: Codable, Hashable, Sendable, Equatable {
    public let filename: String?
    public let mimeType: String?
    public let language: String?
    public let prompt: String?

    public init(
        filename: String? = nil,
        mimeType: String? = nil,
        language: String? = nil,
        prompt: String? = nil
    ) {
        self.filename = filename
        self.mimeType = mimeType
        self.language = language
        self.prompt = prompt
    }
}

public struct VoiceRealtimeParams: Codable, Hashable, Sendable, Equatable {
    public let sessionId: String?
    public let speaker: String?
    public let language: String?
    public let modelTier: ModelTier?
    public let sampleRate: Int?

    public init(
        sessionId: String? = nil,
        speaker: String? = nil,
        language: String? = nil,
        modelTier: ModelTier? = nil,
        sampleRate: Int? = nil
    ) {
        self.sessionId = sessionId
        self.speaker = speaker
        self.language = language
        self.modelTier = modelTier
        self.sampleRate = sampleRate
    }
}

public struct OpenCodeCommandInfo: Codable, Hashable, Sendable, Equatable {
    public let name: String
    public let description: String?

    public init(
        name: String,
        description: String? = nil
    ) {
        self.name = name
        self.description = description
    }
}

public struct OpenCodeSkillInfo: Codable, Hashable, Sendable, Equatable, Identifiable {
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

public struct OpenCodeMentionRange: Codable, Hashable, Sendable, Equatable {
    public let start: Int
    public let end: Int
    public let text: String

    public init(
        start: Int,
        end: Int,
        text: String
    ) {
        self.start = start
        self.end = end
        self.text = text
    }
}

public struct OpenCodeReferenceInfo: Codable, Hashable, Sendable, Equatable {
    public let name: String
    public let path: String
    public let description: String?
    public let hidden: Bool?
    public let source: OpenCodeReferenceSource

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

public struct OpenCodeFsEntry: Codable, Hashable, Sendable, Equatable {
    public let path: String
    public let type: String

    public init(
        path: String,
        type: String
    ) {
        self.path = path
        self.type = type
    }
}

public struct OpenCodeFileReadResult: Codable, Hashable, Sendable, Equatable {
    public let path: String
    public let content: String
    public let encoding: String
    public let sizeBytes: Int

    public init(
        path: String,
        content: String,
        encoding: String,
        sizeBytes: Int
    ) {
        self.path = path
        self.content = content
        self.encoding = encoding
        self.sizeBytes = sizeBytes
    }
}

public struct OpenCodeFsWriteResult: Codable, Hashable, Sendable, Equatable {
    public let path: String

    public init(
        path: String
    ) {
        self.path = path
    }
}

/// Inline payload vs external URI source for an OpenCode file reference.
public struct OpenCodeFileReferenceSource: Codable, Hashable, Sendable, Equatable {
    public enum Kind: String, Codable, Hashable, Sendable {
        case inline
        case uri
    }

    public let kind: Kind
    public let uri: String?

    public init(
        kind: Kind,
        uri: String? = nil
    ) {
        self.kind = kind
        self.uri = uri
    }
}

public struct OpenCodeFileReference: Codable, Hashable, Sendable, Equatable {
    public let uri: String
    public let source: OpenCodeFileReferenceSource?
    public let name: String?
    public let description: String?
    public let mention: OpenCodeMentionRange?

    public init(
        uri: String,
        source: OpenCodeFileReferenceSource? = nil,
        name: String? = nil,
        description: String? = nil,
        mention: OpenCodeMentionRange? = nil
    ) {
        self.uri = uri
        self.source = source
        self.name = name
        self.description = description
        self.mention = mention
    }
}

public struct OpenCodeAgentMention: Codable, Hashable, Sendable, Equatable {
    public let name: String
    public let mention: OpenCodeMentionRange?

    public init(
        name: String,
        mention: OpenCodeMentionRange? = nil
    ) {
        self.name = name
        self.mention = mention
    }
}

public struct OpenCodeSkillMention: Codable, Hashable, Sendable, Equatable, Identifiable {
    public let id: String
    public let mention: OpenCodeMentionRange?

    public init(
        id: String,
        mention: OpenCodeMentionRange? = nil
    ) {
        self.id = id
        self.mention = mention
    }
}

public struct SessionCommandRequest: Codable, Hashable, Sendable, Equatable {
    public let name: String
    public let text: String
    public let platform: ClientPlatform
    public let modelTier: ModelTier?
    public let localModelId: String?
    public let cloudModelId: String?
    public let context: PromptContext?
    public let attachments: [ChatAttachment]?
    public let files: [OpenCodeFileReference]?
    public let agents: [OpenCodeAgentMention]?
    public let skills: [OpenCodeSkillMention]?
    public let delivery: String?

    public init(
        name: String,
        text: String = "",
        platform: ClientPlatform = .cli,
        modelTier: ModelTier? = nil,
        localModelId: String? = nil,
        cloudModelId: String? = nil,
        context: PromptContext? = nil,
        attachments: [ChatAttachment]? = nil,
        files: [OpenCodeFileReference]? = nil,
        agents: [OpenCodeAgentMention]? = nil,
        skills: [OpenCodeSkillMention]? = nil,
        delivery: String? = nil
    ) {
        self.name = name
        self.text = text
        self.platform = platform
        self.modelTier = modelTier
        self.localModelId = localModelId
        self.cloudModelId = cloudModelId
        self.context = context
        self.attachments = attachments
        self.files = files
        self.agents = agents
        self.skills = skills
        self.delivery = delivery
    }
}

public struct SessionCommandResponse: Codable, Hashable, Sendable, Equatable {
    public let accepted: Bool
    public let messageId: String
    public let mode: InteractionMode
    public let command: String

    public init(
        accepted: Bool,
        messageId: String,
        mode: InteractionMode,
        command: String
    ) {
        self.accepted = accepted
        self.messageId = messageId
        self.mode = mode
        self.command = command
    }
}

public struct SessionSkillRequest: Codable, Hashable, Sendable, Equatable, Identifiable {
    public let id: String
    public let resume: Bool
    public let platform: ClientPlatform
    public let modelTier: ModelTier?
    public let localModelId: String?
    public let cloudModelId: String?

    public init(
        id: String,
        resume: Bool = false,
        platform: ClientPlatform = .cli,
        modelTier: ModelTier? = nil,
        localModelId: String? = nil,
        cloudModelId: String? = nil
    ) {
        self.id = id
        self.resume = resume
        self.platform = platform
        self.modelTier = modelTier
        self.localModelId = localModelId
        self.cloudModelId = cloudModelId
    }
}

public struct SessionSkillResponse: Codable, Hashable, Sendable, Equatable {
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

public struct OpenCodeMCPServer: Codable, Hashable, Sendable, Equatable {
    public let name: String
    public let title: String?
    public let status: String

    public init(
        name: String,
        title: String? = nil,
        status: String
    ) {
        self.name = name
        self.title = title
        self.status = status
    }
}

public struct OpenCodeMCPServersResponse: Codable, Hashable, Sendable, Equatable {
    public let servers: [OpenCodeMCPServer]

    public init(
        servers: [OpenCodeMCPServer]
    ) {
        self.servers = servers
    }
}

public struct OpenCodeCommandsResponse: Codable, Hashable, Sendable, Equatable {
    public let commands: [OpenCodeCommandInfo]

    public init(
        commands: [OpenCodeCommandInfo]
    ) {
        self.commands = commands
    }
}

public struct OpenCodeSkillsResponse: Codable, Hashable, Sendable, Equatable {
    public let skills: [OpenCodeSkillInfo]

    public init(
        skills: [OpenCodeSkillInfo]
    ) {
        self.skills = skills
    }
}

public struct OpenCodeReferencesResponse: Codable, Hashable, Sendable, Equatable {
    public let references: [OpenCodeReferenceInfo]

    public init(
        references: [OpenCodeReferenceInfo]
    ) {
        self.references = references
    }
}

public struct OpenCodeFsEntriesResponse: Codable, Hashable, Sendable, Equatable {
    public let entries: [OpenCodeFsEntry]

    public init(
        entries: [OpenCodeFsEntry]
    ) {
        self.entries = entries
    }
}

public struct PushDeviceTokenRequest: Codable, Hashable, Sendable, Equatable {
    public let platform: ClientPlatform
    /// APNs device token, lowercase hex.

    public let deviceToken: String
    /// ActivityKit push token for the running Live Activity, lowercase hex. Null clears a previously registered token.

    public let liveActivityToken: String?

    public init(
        platform: ClientPlatform,
        deviceToken: String,
        liveActivityToken: String? = nil
    ) {
        self.platform = platform
        self.deviceToken = deviceToken
        self.liveActivityToken = liveActivityToken
    }
}

public struct ActiveStreamToolSnapshot: Codable, Hashable, Sendable, Equatable {
    public let callId: String
    public let engine: EngineKind
    public let toolName: String
    public let args: [String: JSONValue]
    public let status: ToolPartStatus
    /// Raw tool result payload; omitted until the tool call finishes (or fails before producing output).

    public let result: JSONValue?
    public let startedAt: String
    public let completedAt: String?

    public init(
        callId: String,
        engine: EngineKind,
        toolName: String,
        args: [String: JSONValue],
        status: ToolPartStatus,
        result: JSONValue? = nil,
        startedAt: String,
        completedAt: String? = nil
    ) {
        self.callId = callId
        self.engine = engine
        self.toolName = toolName
        self.args = args
        self.status = status
        self.result = result
        self.startedAt = startedAt
        self.completedAt = completedAt
    }
}

public struct ActiveStreamSnapshot: Codable, Hashable, Sendable, Equatable {
    public let sessionId: String
    public let messageId: String
    public let mode: InteractionMode?
    public let engine: EngineKind
    public let modelId: String?
    public let content: String
    public let reasoning: String
    public let tools: [ActiveStreamToolSnapshot]
    public let parts: [TranscriptPart]
    public let diffs: [CodeDiffPayload]
    public let phase: RunPhase?
    /// Start timestamp of the current phase, for live elapsed labels.

    public let phaseStartedAt: String?
    /// Running tool call id when phase=tool_running.

    public let activeToolCallId: String?
    /// Canonical running tool name when phase=tool_running.

    public let activeToolName: String?
    public let startedAt: String
    public let updatedAt: String

    public init(
        sessionId: String,
        messageId: String,
        mode: InteractionMode? = nil,
        engine: EngineKind,
        modelId: String? = nil,
        content: String,
        reasoning: String,
        tools: [ActiveStreamToolSnapshot],
        parts: [TranscriptPart],
        diffs: [CodeDiffPayload],
        phase: RunPhase? = nil,
        phaseStartedAt: String? = nil,
        activeToolCallId: String? = nil,
        activeToolName: String? = nil,
        startedAt: String,
        updatedAt: String
    ) {
        self.sessionId = sessionId
        self.messageId = messageId
        self.mode = mode
        self.engine = engine
        self.modelId = modelId
        self.content = content
        self.reasoning = reasoning
        self.tools = tools
        self.parts = parts
        self.diffs = diffs
        self.phase = phase
        self.phaseStartedAt = phaseStartedAt
        self.activeToolCallId = activeToolCallId
        self.activeToolName = activeToolName
        self.startedAt = startedAt
        self.updatedAt = updatedAt
    }
}

/// A turn accepted via HTTP 202 but still queued behind the session's active turn. Its user message is not persisted yet, so session snapshots surface these for client-side restore (refresh / SSE reconnect).
public struct QueuedTurnSnapshot: Codable, Hashable, Sendable, Equatable {
    /// Assistant message id reserved for the queued turn.

    public let messageId: String
    public let content: String
    public let platform: ClientPlatform
    public let enqueuedAt: String

    public init(
        messageId: String,
        content: String,
        platform: ClientPlatform,
        enqueuedAt: String
    ) {
        self.messageId = messageId
        self.content = content
        self.platform = platform
        self.enqueuedAt = enqueuedAt
    }
}

public struct WorkspaceDirectoryEntry: Codable, Hashable, Sendable, Equatable {
    public let name: String
    public let path: String
    public let isGitRepo: Bool

    public init(
        name: String,
        path: String,
        isGitRepo: Bool
    ) {
        self.name = name
        self.path = path
        self.isGitRepo = isGitRepo
    }
}

public struct WorkspaceListResponse: Codable, Hashable, Sendable, Equatable {
    public let defaultWorkspace: String
    public let currentDir: String
    /// Null when the current directory is an allowed root (no parent inside the allowed roots).

    public let parentDir: String?
    public let entries: [WorkspaceDirectoryEntry]

    public init(
        defaultWorkspace: String,
        currentDir: String,
        parentDir: String? = nil,
        entries: [WorkspaceDirectoryEntry]
    ) {
        self.defaultWorkspace = defaultWorkspace
        self.currentDir = currentDir
        self.parentDir = parentDir
        self.entries = entries
    }
}

public struct OmniModelRegistryEntry: Codable, Hashable, Sendable, Equatable {
    public let kind: String
    public let modelId: String
    public let endpoint: String
    public let downloadStatus: String
    public let runtimeStatus: String
    public let switchPolicy: String
    public let capabilities: [String]
    public let quantization: String?
    public let contextWindow: Int?
    public let estimatedMemoryMb: Int?

    public init(
        kind: String,
        modelId: String,
        endpoint: String,
        downloadStatus: String,
        runtimeStatus: String,
        switchPolicy: String,
        capabilities: [String],
        quantization: String? = nil,
        contextWindow: Int? = nil,
        estimatedMemoryMb: Int? = nil
    ) {
        self.kind = kind
        self.modelId = modelId
        self.endpoint = endpoint
        self.downloadStatus = downloadStatus
        self.runtimeStatus = runtimeStatus
        self.switchPolicy = switchPolicy
        self.capabilities = capabilities
        self.quantization = quantization
        self.contextWindow = contextWindow
        self.estimatedMemoryMb = estimatedMemoryMb
    }
}

public struct OmniHealthStatus: Codable, Hashable, Sendable, Equatable {
    public struct ServiceFlag: Codable, Hashable, Sendable, Equatable {
        public let ok: Bool
        public let latencyMs: Int?
        public let version: String?
        public let error: String?
        /// Currently loaded model id, when the service hosts exactly one (MLX).

        public let model: String?
        /// Resident memory of the service process in MB, when detectable (MLX).

        public let memoryMb: Int?

        public init(
            ok: Bool,
            latencyMs: Int? = nil,
            version: String? = nil,
            error: String? = nil,
            model: String? = nil,
            memoryMb: Int? = nil
        ) {
            self.ok = ok
            self.latencyMs = latencyMs
            self.version = version
            self.error = error
            self.model = model
            self.memoryMb = memoryMb
        }
    }
    public struct MlxFlag: Codable, Hashable, Sendable, Equatable {
        public let ok: Bool
        public let latencyMs: Int?
        public let version: String?
        public let error: String?
        /// Model id the MLX Swift text server was booted with (--model), null-safe: omitted when undetectable.

        public let model: String?
        /// Resident memory (RSS) of the MLX Swift text server process in MB.

        public let memoryMb: Int?

        public init(
            ok: Bool,
            latencyMs: Int? = nil,
            version: String? = nil,
            error: String? = nil,
            model: String? = nil,
            memoryMb: Int? = nil
        ) {
            self.ok = ok
            self.latencyMs = latencyMs
            self.version = version
            self.error = error
            self.model = model
            self.memoryMb = memoryMb
        }
    }
    public struct CloudFlag: Codable, Hashable, Sendable, Equatable {
        public let configured: Bool
        public let baseUrl: String
        public let model: String
        public let provider: String?

        public init(
            configured: Bool,
            baseUrl: String,
            model: String,
            provider: String? = nil
        ) {
            self.configured = configured
            self.baseUrl = baseUrl
            self.model = model
            self.provider = provider
        }
    }
    public struct ImageGenFlag: Codable, Hashable, Sendable, Equatable {
        public let ok: Bool
        public let model: String
        public let baseUrl: String
        public let error: String?

        public init(
            ok: Bool,
            model: String,
            baseUrl: String,
            error: String? = nil
        ) {
            self.ok = ok
            self.model = model
            self.baseUrl = baseUrl
            self.error = error
        }
    }
    public struct MlxModel: Codable, Hashable, Sendable, Equatable, Identifiable {
        public let id: String
        public let role: String

        public init(
            id: String,
            role: String
        ) {
            self.id = id
            self.role = role
        }
    }
    public struct EmbeddingFlag: Codable, Hashable, Sendable, Equatable {
        public let mode: String
        public let provider: String
        public let model: String
        public let dimensions: Int
        public let endpoint: String?

        public init(
            mode: String,
            provider: String,
            model: String,
            dimensions: Int,
            endpoint: String? = nil
        ) {
            self.mode = mode
            self.provider = provider
            self.model = model
            self.dimensions = dimensions
            self.endpoint = endpoint
        }
    }
    public struct MlxQueue: Codable, Hashable, Sendable, Equatable {
        public let running: Bool
        public let activeLabel: String?
        public let pendingCount: Int
        public let completedCount: Int

        public init(
            running: Bool,
            activeLabel: String? = nil,
            pendingCount: Int,
            completedCount: Int
        ) {
            self.running = running
            self.activeLabel = activeLabel
            self.pendingCount = pendingCount
            self.completedCount = completedCount
        }
    }
    public struct Services: Codable, Hashable, Sendable, Equatable {
        public let postgres: ServiceFlag
        public let mlxLocal: MlxFlag
        public let mlxVlm: ServiceFlag?
        public let opencodeV2: ServiceFlag
        public let cloud: CloudFlag?
        public let imageGen: ImageGenFlag?
        public let embedding: EmbeddingFlag?
        public let modelRegistry: [OmniModelRegistryEntry]?
        public let mlxModels: [MlxModel]?
        public let mlxQueue: MlxQueue
        public let sseConnections: Int
        public let mcpToolsCount: Int

        public init(
            postgres: ServiceFlag,
            mlxLocal: MlxFlag,
            mlxVlm: ServiceFlag? = nil,
            opencodeV2: ServiceFlag,
            cloud: CloudFlag? = nil,
            imageGen: ImageGenFlag? = nil,
            embedding: EmbeddingFlag? = nil,
            modelRegistry: [OmniModelRegistryEntry]? = nil,
            mlxModels: [MlxModel]? = nil,
            mlxQueue: MlxQueue,
            sseConnections: Int,
            mcpToolsCount: Int
        ) {
            self.postgres = postgres
            self.mlxLocal = mlxLocal
            self.mlxVlm = mlxVlm
            self.opencodeV2 = opencodeV2
            self.cloud = cloud
            self.imageGen = imageGen
            self.embedding = embedding
            self.modelRegistry = modelRegistry
            self.mlxModels = mlxModels
            self.mlxQueue = mlxQueue
            self.sseConnections = sseConnections
            self.mcpToolsCount = mcpToolsCount
        }
    }
    public let status: String
    public let timestamp: String
    public let services: Services

    public init(
        status: String,
        timestamp: String,
        services: Services
    ) {
        self.status = status
        self.timestamp = timestamp
        self.services = services
    }
}

public struct PickWorkspaceFolderResponse: Codable, Hashable, Sendable, Equatable {
    public let path: String?
    public let cancelled: Bool
    public let timedOut: Bool?

    public init(
        path: String? = nil,
        cancelled: Bool,
        timedOut: Bool? = nil
    ) {
        self.path = path
        self.cancelled = cancelled
        self.timedOut = timedOut
    }
}

public struct ChatWorkspaceSkillSummary: Codable, Hashable, Sendable, Equatable {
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

public struct ChatWorkspaceSkillsResponse: Codable, Hashable, Sendable, Equatable {
    public let mode: String?
    public let skills: [ChatWorkspaceSkillSummary]

    public init(
        mode: String? = nil,
        skills: [ChatWorkspaceSkillSummary]
    ) {
        self.mode = mode
        self.skills = skills
    }
}

public struct MCPToolSummary: Codable, Hashable, Sendable, Equatable {
    public let name: String
    public let serverId: String
    public let description: String
    public let riskLevel: String
    public let inputSchema: [String: JSONValue]

    public init(
        name: String,
        serverId: String,
        description: String,
        riskLevel: String,
        inputSchema: [String: JSONValue]
    ) {
        self.name = name
        self.serverId = serverId
        self.description = description
        self.riskLevel = riskLevel
        self.inputSchema = inputSchema
    }
}

public struct MCPToolsResponse: Codable, Hashable, Sendable, Equatable {
    public let tools: [MCPToolSummary]

    public init(
        tools: [MCPToolSummary]
    ) {
        self.tools = tools
    }
}

public struct LogStreamSummary: Codable, Hashable, Sendable, Equatable, Identifiable {
    public let id: String
    public let file: String
    public let sizeBytes: Int
    public let modifiedAt: String

    public init(
        id: String,
        file: String,
        sizeBytes: Int,
        modifiedAt: String
    ) {
        self.id = id
        self.file = file
        self.sizeBytes = sizeBytes
        self.modifiedAt = modifiedAt
    }
}

public struct LogsCatalog: Codable, Hashable, Sendable, Equatable {
    public let dir: String
    public let streams: [LogStreamSummary]

    public init(
        dir: String,
        streams: [LogStreamSummary]
    ) {
        self.dir = dir
        self.streams = streams
    }
}

public struct LogTailResponse: Codable, Hashable, Sendable, Equatable {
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

public enum TranscriptPartKind: String, Codable, Hashable, Sendable, CaseIterable {
    case text
    case reasoning
    case tool
}

public enum ToolPartStatus: String, Codable, Hashable, Sendable, CaseIterable {
    case running
    case success
    case error
}

/// Ordered assistant output part, mirroring OpenCode's SessionMessageAssistant.content[]. Strict discriminated union in TS; tolerant flat struct in Swift (x-swift-flat).
public struct TranscriptPart: Codable, Hashable, Sendable, Equatable {
    public enum Kind: String, Codable, Hashable, Sendable {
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
    public let status: ToolPartStatus?
    public let result: JSONValue?
    public let startedAt: String?
    public let completedAt: String?

    public init(
        kind: Kind,
        partId: String,
        text: String? = nil,
        callId: String? = nil,
        toolName: String? = nil,
        args: [String: JSONValue]? = nil,
        status: ToolPartStatus? = nil,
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

public struct CodeDiffPayload: Codable, Hashable, Sendable, Equatable {
    public let filePath: String
    public let originalContent: String
    public let modifiedContent: String
    public let unifiedDiff: String
    public let language: String?
    /// OpenCode per-file stats, when available.

    public let additions: Int?
    public let deletions: Int?
    public let status: String?
    /// Assistant message that produced this diff (for precise Web attachment).

    public let messageId: String?

    public init(
        filePath: String,
        originalContent: String,
        modifiedContent: String,
        unifiedDiff: String,
        language: String? = nil,
        additions: Int? = nil,
        deletions: Int? = nil,
        status: String? = nil,
        messageId: String? = nil
    ) {
        self.filePath = filePath
        self.originalContent = originalContent
        self.modifiedContent = modifiedContent
        self.unifiedDiff = unifiedDiff
        self.language = language
        self.additions = additions
        self.deletions = deletions
        self.status = status
        self.messageId = messageId
    }
}

/// The TS wrapper clamps null/NaN/negative values to 0; the raw generated schema only validates.
public struct TokenUsage: Codable, Hashable, Sendable, Equatable {
    public let promptTokens: Int?
    public let completionTokens: Int?

    public init(
        promptTokens: Int? = nil,
        completionTokens: Int? = nil
    ) {
        self.promptTokens = promptTokens
        self.completionTokens = completionTokens
    }
}

public struct FormOption: Codable, Hashable, Sendable, Equatable {
    public let value: String
    public let label: String
    public let description: String?

    public init(
        value: String,
        label: String,
        description: String? = nil
    ) {
        self.value = value
        self.label = label
        self.description = description
    }
}

/// Open question-form field; unknown extra keys are preserved (TS passthrough).
public struct FormField: Codable, Hashable, Sendable, Equatable {
    public let key: String
    public let type: String
    public let title: String?
    public let description: String?
    public let required: Bool?
    public let hidden: Bool?
    public let placeholder: String?
    public let `default`: FormAnswerValue?
    public let url: String?
    public let options: [FormOption]?

    private enum CodingKeys: String, CodingKey {
        case key
        case type
        case title
        case description
        case required
        case hidden
        case placeholder
        case `default` = "default"
        case url
        case options
    }

    public init(
        key: String,
        type: String,
        title: String? = nil,
        description: String? = nil,
        required: Bool? = nil,
        hidden: Bool? = nil,
        placeholder: String? = nil,
        `default`: FormAnswerValue? = nil,
        url: String? = nil,
        options: [FormOption]? = nil
    ) {
        self.key = key
        self.type = type
        self.title = title
        self.description = description
        self.required = required
        self.hidden = hidden
        self.placeholder = placeholder
        self.`default` = `default`
        self.url = url
        self.options = options
    }
}

public struct FormRequest: Codable, Hashable, Sendable, Equatable, Identifiable {
    public let id: String
    public let sessionId: String
    public let title: String
    public let fields: [FormField]

    public init(
        id: String,
        sessionId: String,
        title: String,
        fields: [FormField]
    ) {
        self.id = id
        self.sessionId = sessionId
        self.title = title
        self.fields = fields
    }
}

public enum FormResolutionStatus: String, Codable, Hashable, Sendable, CaseIterable {
    case answered
    case cancelled
}

public struct SessionUpdatedPayload: Codable, Hashable, Sendable, Equatable {
    public let session: Session

    public init(
        session: Session
    ) {
        self.session = session
    }
}

public struct ModeSwitchedPayload: Codable, Hashable, Sendable, Equatable {
    public let from: InteractionMode
    public let to: InteractionMode
    public let bridgedMemoryCount: Int

    public init(
        from: InteractionMode,
        to: InteractionMode,
        bridgedMemoryCount: Int
    ) {
        self.from = from
        self.to = to
        self.bridgedMemoryCount = bridgedMemoryCount
    }
}

public struct MessageStartedPayload: Codable, Hashable, Sendable, Equatable {
    public let messageId: String
    public let mode: InteractionMode?
    public let engine: EngineKind
    public let modelId: String

    public init(
        messageId: String,
        mode: InteractionMode? = nil,
        engine: EngineKind,
        modelId: String
    ) {
        self.messageId = messageId
        self.mode = mode
        self.engine = engine
        self.modelId = modelId
    }
}

public struct MessageCompletedPayload: Codable, Hashable, Sendable, Equatable {
    public let messageId: String
    public let mode: InteractionMode?
    public let engine: EngineKind
    public let modelId: String
    /// Authoritative flattened assistant text (same projection as text parts). New servers always send this; clients fall back to deriving it from `parts` for older servers.

    public let content: String?
    /// Authoritative ordered parts from the final assistant message.

    public let parts: [TranscriptPart]?
    /// OpenCode assistant message finish reason (stop/length/tool-calls/error/...).

    public let finish: String?
    /// OpenCode assistant message error, if the turn ended in failure.

    public let error: MessageError?
    /// True when the turn was aborted/interrupted rather than completed normally.

    public let interrupted: Bool?
    /// Authoritative reasoning text (reconciles missed reasoning deltas).

    public let reasoning: String?
    public let usage: TokenUsage?

    public init(
        messageId: String,
        mode: InteractionMode? = nil,
        engine: EngineKind,
        modelId: String,
        content: String? = nil,
        parts: [TranscriptPart]? = nil,
        finish: String? = nil,
        error: MessageError? = nil,
        interrupted: Bool? = nil,
        reasoning: String? = nil,
        usage: TokenUsage? = nil
    ) {
        self.messageId = messageId
        self.mode = mode
        self.engine = engine
        self.modelId = modelId
        self.content = content
        self.parts = parts
        self.finish = finish
        self.error = error
        self.interrupted = interrupted
        self.reasoning = reasoning
        self.usage = usage
    }
}

public struct MessagePartPayload: Codable, Hashable, Sendable, Equatable {
    public let messageId: String
    public let part: TranscriptPart

    public init(
        messageId: String,
        part: TranscriptPart
    ) {
        self.messageId = messageId
        self.part = part
    }
}

public enum MessagePartDeltaKind: String, Codable, Hashable, Sendable, CaseIterable {
    case text
    case reasoning
}

public struct MessagePartDeltaPayload: Codable, Hashable, Sendable, Equatable {
    public let messageId: String
    public let partId: String
    public let kind: MessagePartDeltaKind
    public let delta: String

    public init(
        messageId: String,
        partId: String,
        kind: MessagePartDeltaKind,
        delta: String
    ) {
        self.messageId = messageId
        self.partId = partId
        self.kind = kind
        self.delta = delta
    }
}

/// Current server-side phase of an in-flight assistant turn, surfaced so clients never mistake a finished tool step for active work.
public enum RunPhase: String, Codable, Hashable, Sendable, CaseIterable {
    case thinking
    case answering
    case toolRunning = "tool_running"
}

public struct MessageStatusPayload: Codable, Hashable, Sendable, Equatable {
    public let messageId: String
    public let phase: RunPhase
    public let startedAt: String
    /// Running tool call id when phase=tool_running.

    public let toolCallId: String?
    /// Canonical running tool name when phase=tool_running.

    public let toolName: String?

    public init(
        messageId: String,
        phase: RunPhase,
        startedAt: String,
        toolCallId: String? = nil,
        toolName: String? = nil
    ) {
        self.messageId = messageId
        self.phase = phase
        self.startedAt = startedAt
        self.toolCallId = toolCallId
        self.toolName = toolName
    }
}

public struct FormRequestedPayload: Codable, Hashable, Sendable, Equatable {
    public let form: FormRequest

    public init(
        form: FormRequest
    ) {
        self.form = form
    }
}

public struct FormResolvedPayload: Codable, Hashable, Sendable, Equatable {
    public let formId: String
    public let status: FormResolutionStatus

    public init(
        formId: String,
        status: FormResolutionStatus
    ) {
        self.formId = formId
        self.status = status
    }
}

public struct ApprovalRequestedPayload: Codable, Hashable, Sendable, Equatable {
    public let request: ApprovalRequest

    public init(
        request: ApprovalRequest
    ) {
        self.request = request
    }
}

public struct ApprovalResolvedPayload: Codable, Hashable, Sendable, Equatable {
    public let request: ApprovalRequest

    public init(
        request: ApprovalRequest
    ) {
        self.request = request
    }
}

public struct MemorySyncedPayload: Codable, Hashable, Sendable, Equatable {
    public let fromMode: InteractionMode
    public let toMode: InteractionMode
    public let entriesSynced: Int
    /// Number of OpenCode bridge notes written by this sync. Older servers omit this field; entriesSynced remains the cross-mode context read count.

    public let writtenEntries: Int?

    public init(
        fromMode: InteractionMode,
        toMode: InteractionMode,
        entriesSynced: Int,
        writtenEntries: Int? = nil
    ) {
        self.fromMode = fromMode
        self.toMode = toMode
        self.entriesSynced = entriesSynced
        self.writtenEntries = writtenEntries
    }
}

public struct HeartbeatPayload: Codable, Hashable, Sendable, Equatable {
    public let activeConnections: Int
    /// Ephemeral ID generated on server boot so clients detect process restarts across reconnects.

    public let serverInstanceId: String?
    /// True when Last-Event-ID could not be replayed cleanly (restart or evicted replay window) and the client should reload session state.

    public let resyncRequired: Bool?
    public let resyncReason: String?

    public init(
        activeConnections: Int,
        serverInstanceId: String? = nil,
        resyncRequired: Bool? = nil,
        resyncReason: String? = nil
    ) {
        self.activeConnections = activeConnections
        self.serverInstanceId = serverInstanceId
        self.resyncRequired = resyncRequired
        self.resyncReason = resyncReason
    }
}

public struct ErrorPayload: Codable, Hashable, Sendable, Equatable {
    public let code: String
    public let message: String
    public let recoverable: Bool

    public init(
        code: String,
        message: String,
        recoverable: Bool
    ) {
        self.code = code
        self.message = message
        self.recoverable = recoverable
    }
}

/// A prompt was accepted (HTTP 202) but is queued behind the session's active turn. The user message is persisted only when the queued turn starts executing, so clients must keep their optimistic bubble until turn.started/turn.queue.cleared reconciles it.
public struct TurnQueuedPayload: Codable, Hashable, Sendable, Equatable {
    /// Assistant message id reserved for the queued turn (from the 202 response).

    public let messageId: String
    /// Raw prompt text, so non-sending clients can render the queued question.

    public let content: String
    public let platform: ClientPlatform
    /// Queue depth after this enqueue (1-based).

    public let position: Int

    public init(
        messageId: String,
        content: String,
        platform: ClientPlatform,
        position: Int
    ) {
        self.messageId = messageId
        self.content = content
        self.platform = platform
        self.position = position
    }
}

/// A queued turn left the queue and started executing; its user message is now persisted.
public struct TurnStartedPayload: Codable, Hashable, Sendable, Equatable {
    /// Assistant message id reserved for the turn that is starting.

    public let messageId: String
    /// Turns still queued behind the one that just started.

    public let remaining: Int

    public init(
        messageId: String,
        remaining: Int
    ) {
        self.messageId = messageId
        self.remaining = remaining
    }
}

/// A stop (abort/truncate/delete) dropped queued turns. Their user messages were never persisted, so clients must remove the corresponding optimistic bubbles. When `messageId` is present this was a conditional cancellation of one specific queued turn (which may be in the middle of the queue).
public struct TurnQueueClearedPayload: Codable, Hashable, Sendable, Equatable {
    /// Number of queued turns dropped from the tail of the queue.

    public let droppedCount: Int
    /// Reserved assistant/turn id of the single queued turn cancelled by a conditional stop.

    public let messageId: String?
    /// Authoritative number of queued turns still waiting after this clear.

    public let remaining: Int?

    public init(
        droppedCount: Int,
        messageId: String? = nil,
        remaining: Int? = nil
    ) {
        self.droppedCount = droppedCount
        self.messageId = messageId
        self.remaining = remaining
    }
}
