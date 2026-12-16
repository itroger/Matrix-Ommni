import Foundation

extension OmniAPIClient {
    // MARK: - MCP Catalog (Matrix Chat registry + OpenCode servers)

    /// Matrix Chat MCP registry tools (Chat mode's tool source). Mirrors
    /// client-sdk `listMCPTools`.
    public func listMCPTools() async throws -> [MCPToolSummary] {
        struct Response: Decodable { let tools: [MCPToolSummary] }
        let response: Response = try await request("api/mastra/matrix/mcp/tools")
        return response.tools
    }

    /// OpenCode-native MCP servers (Code mode's tool source), scoped to the
    /// given workspace when provided. Mirrors client-sdk `listOpenCodeMCP`.
    public func listOpenCodeMCP(workspacePath: String? = nil) async throws -> [OpenCodeMCPServer] {
        struct Response: Decodable { let servers: [OpenCodeMCPServer] }
        let queryItems = workspacePath.flatMap { $0.isEmpty ? nil : [URLQueryItem(name: "workspace", value: $0)] }
        let response: Response = try await request(
            "api/mastra/matrix/opencode/mcp",
            queryItems: queryItems
        )
        return response.servers
    }

    public func listProjectCommands(workspacePath: String? = nil) async throws -> [OpenCodeCommandInfo] {
        guard let workspacePath, !workspacePath.isEmpty else { return [] }
        struct Response: Decodable { let commands: [OpenCodeCommandInfo] }
        let queryItems = [URLQueryItem(name: "workspace", value: workspacePath)]
        let response: Response = try await request(
            "api/mastra/matrix/capabilities/commands",
            queryItems: queryItems
        )
        return response.commands
    }

    public func listProjectSkills(workspacePath: String? = nil) async throws -> [OpenCodeSkillInfo] {
        guard let workspacePath, !workspacePath.isEmpty else { return [] }
        struct Response: Decodable { let skills: [OpenCodeSkillInfo] }
        let queryItems = [URLQueryItem(name: "workspace", value: workspacePath)]
        let response: Response = try await request(
            "api/mastra/matrix/capabilities/skills",
            queryItems: queryItems
        )
        return response.skills
    }

    public func listChatWorkspaceSkills() async throws -> [ChatWorkspaceSkillSummary] {
        struct Response: Decodable { let skills: [ChatWorkspaceSkillSummary] }
        let response: Response = try await request("api/mastra/matrix/chat/workspace/skills")
        return response.skills
    }

    public func readProjectSkillFile(
        skillId: String,
        path: String,
        workspacePath: String? = nil
    ) async throws -> OpenCodeFileReadResult {
        var queryItems = [URLQueryItem(name: "path", value: path)]
        if let workspacePath, !workspacePath.isEmpty {
            queryItems.append(URLQueryItem(name: "workspace", value: workspacePath))
        }
        let encodedId = skillId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? skillId
        return try await request(
            "api/mastra/matrix/capabilities/skills/\(encodedId)/file",
            queryItems: queryItems
        )
    }

    public func listProjectReferences(workspacePath: String? = nil) async throws -> [OpenCodeReferenceInfo] {
        guard let workspacePath, !workspacePath.isEmpty else { return [] }
        struct Response: Decodable { let references: [OpenCodeReferenceInfo] }
        let queryItems = [URLQueryItem(name: "workspace", value: workspacePath)]
        let response: Response = try await request(
            "api/mastra/matrix/capabilities/references",
            queryItems: queryItems
        )
        return response.references
    }

    public func findProjectFiles(
        query: String,
        type: String? = nil,
        limit: Int? = nil,
        workspacePath: String? = nil
    ) async throws -> [OpenCodeFsEntry] {
        guard let workspacePath, !workspacePath.isEmpty else { return [] }
        struct Response: Decodable { let entries: [OpenCodeFsEntry] }
        var queryItems = [URLQueryItem(name: "query", value: query)]
        if let type, !type.isEmpty {
            queryItems.append(URLQueryItem(name: "type", value: type))
        }
        if let limit {
            queryItems.append(URLQueryItem(name: "limit", value: String(limit)))
        }
        queryItems.append(URLQueryItem(name: "workspace", value: workspacePath))
        let response: Response = try await request(
            "api/mastra/matrix/capabilities/fs/find",
            queryItems: queryItems
        )
        return response.entries
    }

    public func listProjectFiles(
        path: String? = nil,
        workspacePath: String? = nil
    ) async throws -> [OpenCodeFsEntry] {
        guard let workspacePath, !workspacePath.isEmpty else { return [] }
        struct Response: Decodable { let entries: [OpenCodeFsEntry] }
        var queryItems: [URLQueryItem] = []
        if let path, !path.isEmpty {
            queryItems.append(URLQueryItem(name: "path", value: path))
        }
        queryItems.append(URLQueryItem(name: "workspace", value: workspacePath))
        let response: Response = try await request(
            "api/mastra/matrix/capabilities/fs/list",
            queryItems: queryItems.isEmpty ? nil : queryItems
        )
        return response.entries
    }

    public func readOpenCodeFile(
        path: String,
        workspacePath: String? = nil
    ) async throws -> OpenCodeFileReadResult {
        var queryItems = [URLQueryItem(name: "path", value: path)]
        if let workspacePath, !workspacePath.isEmpty {
            queryItems.append(URLQueryItem(name: "workspace", value: workspacePath))
        }
        return try await request(
            "api/mastra/matrix/opencode/fs/read",
            queryItems: queryItems
        )
    }

    public func writeOpenCodeFile(
        path: String,
        content: String,
        encoding: String = "utf8",
        workspacePath: String? = nil
    ) async throws -> OpenCodeFsWriteResult {
        struct Payload: Encodable {
            let workspace: String?
            let path: String
            let content: String
            let encoding: String
        }
        return try await request(
            "api/mastra/matrix/opencode/fs/write",
            body: Payload(workspace: workspacePath, path: path, content: content, encoding: encoding)
        )
    }

    public func runSessionCommand(
        sessionId: String,
        name: String,
        text: String = "",
        platform: ClientPlatform = .macos,
        modelTier: ModelTier? = nil,
        localModelId: String? = nil
    ) async throws -> SessionCommandResponse {
        struct Payload: Encodable {
            let name: String
            let text: String
            let platform: ClientPlatform
            let modelTier: ModelTier?
            let localModelId: String?
        }
        let encodedId = sessionId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? sessionId
        return try await request(
            "api/mastra/matrix/sessions/\(encodedId)/command",
            body: Payload(
                name: name,
                text: text,
                platform: platform,
                modelTier: modelTier,
                localModelId: localModelId
            )
        )
    }

    public func activateSessionSkill(
        sessionId: String,
        id: String,
        resume: Bool = false,
        platform: ClientPlatform = .macos,
        modelTier: ModelTier? = nil,
        localModelId: String? = nil
    ) async throws -> SessionSkillResponse {
        struct Payload: Encodable {
            let id: String
            let resume: Bool
            let platform: ClientPlatform
            let modelTier: ModelTier?
            let localModelId: String?
        }
        let encodedId = sessionId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? sessionId
        return try await request(
            "api/mastra/matrix/sessions/\(encodedId)/skill",
            body: Payload(
                id: id,
                resume: resume,
                platform: platform,
                modelTier: modelTier,
                localModelId: localModelId
            )
        )
    }

    // MARK: - APNs Push Registration

    /// Registers / refreshes this device's APNs tokens with the agent server so
    /// approval events can be delivered while the iOS app is suspended (SSE is
    /// only alive in the foreground). `deviceToken` is the plain APNs token
    /// (hex-encoded here); `liveActivityToken` (optional) enables Dynamic
    /// Island / Lock Screen live-activity updates over push. Matches the
    /// generated `PushDeviceTokenRequest` contract (`push.schema.json`).
    public func registerPushTokens(
        deviceToken: Data,
        liveActivityToken: Data? = nil,
        platform: ClientPlatform = .ios
    ) async throws {
        struct Payload: Encodable {
            let platform: ClientPlatform
            let deviceToken: String
            let liveActivityToken: String?
        }
        try await sendJSON(
            "api/mastra/matrix/push/device-token",
            body: Payload(
                platform: platform,
                deviceToken: deviceToken.map { String(format: "%02x", $0) }.joined(),
                liveActivityToken: liveActivityToken.map { $0.map { String(format: "%02x", $0) }.joined() }
            )
        )
    }

    // MARK: - OpenCode Question Forms

    public func listForms(sessionId: String) async throws -> [FormRequest] {
        struct Response: Decodable { let forms: [FormRequest] }
        let response: Response = try await request(
            "api/mastra/matrix/sessions/\(sessionId)/forms"
        )
        return response.forms
    }

    public func replyForm(
        sessionId: String,
        formId: String,
        answer: [String: FormAnswerValue]
    ) async throws {
        struct Payload: Encodable { let answer: [String: FormAnswerValue] }
        try await sendJSON(
            "api/mastra/matrix/sessions/\(sessionId)/forms/\(formId)/reply",
            body: Payload(answer: answer)
        )
    }

    public func cancelForm(sessionId: String, formId: String) async throws {
        try await sendEmpty(
            "api/mastra/matrix/sessions/\(sessionId)/forms/\(formId)/cancel"
        )
    }

}
