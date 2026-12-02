import Foundation

public enum InteractionMode: String, Codable, Sendable {
    case chat
    case code
}

public enum ClientPlatform: String, Codable, Sendable {
    case cli
    case web
    case macos
    case ios
}

public enum ModelTier: String, Codable, Sendable {
    case auto
    case local
    case cloudFast = "cloud-fast"
    case cloudReasoning = "cloud-reasoning"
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

public struct OmniSession: Codable, Sendable, Identifiable {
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

public struct ApprovalRequest: Codable, Sendable, Identifiable {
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
