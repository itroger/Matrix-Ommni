import Foundation

extension OmniAPIClient {
    private func normalizedWorkspace(_ workspacePath: String?) -> String? {
        guard let workspacePath, !workspacePath.isEmpty else { return nil }
        return workspacePath
    }

    // MARK: - MCP Catalog (Matrix Chat registry + OpenCode servers)

    /// Matrix Chat MCP registry tools (Chat mode's tool source). Mirrors
    /// client-sdk `listMCPTools`.
    public func listMCPTools() async throws -> [MCPToolSummary] {
        let output = try await call { try await api.listMCPTools(.init()) }
        return try output.ok.body.json.tools
    }

    /// OpenCode-native MCP servers (Code mode's tool source), scoped to the
    /// given workspace when provided. Mirrors client-sdk `listOpenCodeMCP`.
    public func listOpenCodeMCP(workspacePath: String? = nil) async throws -> [OpenCodeMCPServer] {
        let output = try await call { try await api.listOpenCodeMCP(
            .init(query: .init(workspace: normalizedWorkspace(workspacePath)))
        ) }
        return try output.ok.body.json.servers
    }

    public func listProjectCommands(workspacePath: String? = nil) async throws -> [OpenCodeCommandInfo] {
        guard let workspacePath = normalizedWorkspace(workspacePath) else { return [] }
        let output = try await call { try await api.listProjectCommands(
            .init(query: .init(workspace: workspacePath))
        ) }
        return try output.ok.body.json.commands
    }

    public func listProjectSkills(workspacePath: String? = nil) async throws -> [OpenCodeSkillInfo] {
        guard let workspacePath = normalizedWorkspace(workspacePath) else { return [] }
        let output = try await call { try await api.listProjectSkills(
            .init(query: .init(workspace: workspacePath))
        ) }
        return try output.ok.body.json.skills
    }

    public func listChatWorkspaceSkills() async throws -> [ChatWorkspaceSkillSummary] {
        let output = try await call { try await api.listChatWorkspaceSkills(.init()) }
        return try output.ok.body.json.skills
    }

    public func readProjectSkillFile(
        skillId: String,
        path: String,
        workspacePath: String? = nil
    ) async throws -> OpenCodeFileReadResult {
        let output = try await call { try await api.readProjectSkillFile(
            .init(
                path: .init(skillId: skillId),
                query: .init(
                    path: path,
                    workspace: normalizedWorkspace(workspacePath)
                )
            )
        ) }
        return try output.ok.body.json
    }

    public func listProjectReferences(workspacePath: String? = nil) async throws -> [OpenCodeReferenceInfo] {
        guard let workspacePath = normalizedWorkspace(workspacePath) else { return [] }
        let output = try await call { try await api.listProjectReferences(
            .init(query: .init(workspace: workspacePath))
        ) }
        return try output.ok.body.json.references
    }

    public func findProjectFiles(
        query: String,
        type: String? = nil,
        limit: Int? = nil,
        workspacePath: String? = nil
    ) async throws -> [OpenCodeFsEntry] {
        guard let workspacePath = normalizedWorkspace(workspacePath) else { return [] }
        let normalizedType: String? = {
            guard let type, !type.isEmpty else { return nil }
            return type
        }()
        let output = try await call { try await api.findProjectFiles(
            .init(
                query: .init(
                    query: query,
                    _type: normalizedType,
                    limit: limit,
                    workspace: workspacePath
                )
            )
        ) }
        return try output.ok.body.json.entries
    }

    public func listProjectFiles(
        path: String? = nil,
        workspacePath: String? = nil
    ) async throws -> [OpenCodeFsEntry] {
        guard let workspacePath = normalizedWorkspace(workspacePath) else { return [] }
        let normalizedPath: String? = {
            guard let path, !path.isEmpty else { return nil }
            return path
        }()
        let output = try await call { try await api.listProjectFiles(
            .init(query: .init(path: normalizedPath, workspace: workspacePath))
        ) }
        return try output.ok.body.json.entries
    }

    public func readOpenCodeFile(
        path: String,
        workspacePath: String? = nil
    ) async throws -> OpenCodeFileReadResult {
        let output = try await call { try await api.readOpenCodeFile(
            .init(
                query: .init(
                    path: path,
                    workspace: normalizedWorkspace(workspacePath)
                )
            )
        ) }
        return try output.ok.body.json
    }

    public func writeOpenCodeFile(
        sessionId: String,
        path: String,
        content: String,
        encoding: String = "utf8",
        workspacePath: String? = nil
    ) async throws -> OpenCodeFsWriteResult {
        let body = OpenCodeFsWriteRequest(
            workspace: normalizedWorkspace(workspacePath),
            sessionId: sessionId,
            path: path,
            content: content,
            encoding: encoding
        )
        let output = try await call { try await api.writeOpenCodeFile(.init(body: .json(body))) }
        return try output.ok.body.json
    }

    public func runSessionCommand(
        sessionId: String,
        name: String,
        text: String = "",
        platform: ClientPlatform = .macos,
        modelTier: ModelTier? = nil,
        localModelId: String? = nil
    ) async throws -> SessionCommandResponse {
        let body = Components.Schemas.SessionCommandRequest(
            name: name,
            text: text,
            platform: platform,
            modelTier: modelTier,
            localModelId: localModelId
        )
        let output = try await call { try await api.runSessionCommand(
            .init(
                path: .init(sessionId: sessionId),
                body: .json(body)
            )
        ) }
        switch output {
        case .ok(let response):
            return try response.body.json
        case .accepted(let response):
            return try response.body.json
        case .undocumented(let statusCode, _):
            throw OmniAPIError(statusCode: statusCode)
        }
    }

    public func activateSessionSkill(
        sessionId: String,
        id: String,
        resume: Bool = false,
        platform: ClientPlatform = .macos,
        modelTier: ModelTier? = nil,
        localModelId: String? = nil
    ) async throws -> SessionSkillResponse {
        let body = Components.Schemas.SessionSkillRequest(
            id: id,
            resume: resume,
            platform: platform,
            modelTier: modelTier,
            localModelId: localModelId
        )
        let output = try await call { try await api.activateSessionSkill(
            .init(
                path: .init(sessionId: sessionId),
                body: .json(body)
            )
        ) }
        switch output {
        case .ok(let response):
            return try response.body.json
        case .accepted(let response):
            return try response.body.json
        case .undocumented(let statusCode, _):
            throw OmniAPIError(statusCode: statusCode)
        }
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
        let body = PushDeviceTokenRequest(
            platform: platform,
            deviceToken: deviceToken.map { String(format: "%02x", $0) }.joined(),
            liveActivityToken: liveActivityToken.map { $0.map { String(format: "%02x", $0) }.joined() }
        )
        _ = try await call { try await api.registerPushTokens(.init(body: .json(body))) }
    }

    // MARK: - OpenCode Question Forms

    public func listForms(sessionId: String) async throws -> [FormRequest] {
        let output = try await call { try await api.listForms(
            .init(path: .init(sessionId: sessionId))
        ) }
        return try output.ok.body.json.forms
    }

    public func replyForm(
        sessionId: String,
        formId: String,
        answer: [String: FormAnswerValue]
    ) async throws {
        let body = FormReplyRequest(answer: answer)
        _ = try await call { try await api.replyForm(
            .init(
                path: .init(sessionId: sessionId, formId: formId),
                body: .json(body)
            )
        ) }
    }

    public func cancelForm(sessionId: String, formId: String) async throws {
        _ = try await call { try await api.cancelForm(
            .init(
                path: .init(sessionId: sessionId, formId: formId),
                body: .json(CancelFormRequest())
            )
        ) }
    }
}
