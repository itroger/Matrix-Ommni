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

public enum ModelTier: String, Codable, Sendable, CaseIterable {
    case auto
    case local
    case cloudFast = "cloud-fast"
    case cloudReasoning = "cloud-reasoning"

    public var sourceBadge: String {
        switch self {
        case .local: return "MLX"
        case .cloudFast, .cloudReasoning: return "Vercel AI Gateway"
        case .auto: return "Auto"
        }
    }

    public func displayTitle(for mode: InteractionMode) -> String {
        switch self {
        case .auto: return "Auto"
        case .local: return mode == .code ? "Gemma 4 26B" : "Gemma 4 E4B"
        case .cloudFast, .cloudReasoning: return "DeepSeek V4.1 Flash"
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

public struct OmniMessage: Codable, Sendable, Identifiable {
    public let id: String
    public let sessionId: String
    public let role: MessageRole
    public let mode: InteractionMode
    public let platform: ClientPlatform?
    public let content: String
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
    public var id: String { filePath }
    public let filePath: String
    public let originalContent: String
    public let modifiedContent: String
    public let unifiedDiff: String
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
    public struct CloudGatewayFlag: Codable, Sendable {
        public let configured: Bool
        public let baseUrl: String
        public let model: String
    }
    public struct Services: Codable, Sendable {
        public let postgres: ServiceFlag
        public let mlxLocal: ServiceFlag
        public let opencodeV2: ServiceFlag
        public let cloudGateway: CloudGatewayFlag?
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
    case messageDelta(sessionId: String, messageId: String, delta: String, reasoningDelta: String?)
    case messageCompleted(
        sessionId: String,
        messageId: String,
        content: String,
        engine: EngineKind,
        modelId: String?,
        usage: TokenUsage?
    )
    case toolCall(sessionId: String, callId: String, engine: EngineKind, toolName: String, argsSummary: String)
    case toolResult(sessionId: String, callId: String, engine: EngineKind, toolName: String, ok: Bool)
    case codeDiff(sessionId: String, diff: CodeDiffPayload)
    case approvalRequired(sessionId: String, request: ApprovalRequest)
    case approvalResolved(sessionId: String, approvalId: String, status: ApprovalStatus)
    case error(sessionId: String, code: String, message: String, recoverable: Bool)
    case unknown(type: String)
}
