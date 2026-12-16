import Foundation
import OpenAPIRuntime

extension OmniAPIClient {
    // MARK: - Mastra Memory (Working Memory + pgvector Semantic Recall)

    // Working memory + semantic recall are served natively at
    // `/api/mastra/memory/*`; the working-memory anchor thread and resource id
    // are fixed by the server's Matrix memory engine.

    public func getWorkingMemory() async throws -> String {
        let output = try await call { try await api.getWorkingMemory(
            .init(
                path: .init(threadId: Self.workingMemoryThreadId),
                query: .init(
                    agentId: Self.matrixAgentId,
                    resourceId: Self.matrixResourceId
                )
            )
        ) }
        return try output.ok.body.json.workingMemory ?? ""
    }

    public func updateWorkingMemory(_ content: String) async throws {
        let body = Components.Schemas.UpdateWorkingMemoryRequest(
            workingMemory: content,
            resourceId: Self.matrixResourceId
        )
        _ = try await call { try await api.updateWorkingMemory(
            .init(
                path: .init(threadId: Self.workingMemoryThreadId),
                query: .init(
                    agentId: Self.matrixAgentId,
                    resourceId: Self.matrixResourceId
                ),
                body: .json(body)
            )
        ) }
    }

    public func searchMemories(query: String, limit: Int = 8) async throws -> [MemorySearchHit] {
        let output = try await call { try await api.searchMemories(
            .init(
                query: .init(
                    agentId: Self.matrixAgentId,
                    searchQuery: query,
                    resourceId: Self.matrixResourceId,
                    limit: limit
                )
            )
        ) }
        return try output.ok.body.json.results ?? []
    }

    // MARK: - Mastra vNext Workflows (with suspend/resume)

    // Workflow orchestration is served natively at `/api/mastra/workflows/*`:
    // create-run → start/resume (fire-and-forget) → poll the run result.

    /// Native `GET /workflows` returns a record keyed by workflow id; map it to
    /// the Matrix `WorkflowSummary` shape.
    public func listWorkflows() async throws -> [WorkflowSummary] {
        let output = try await call { try await api.listWorkflows(.init()) }
        let record = try output.ok.body.json.additionalProperties
        return record.map { id, info in
            WorkflowSummary(
                id: id,
                name: info.name ?? id,
                description: info.description ?? "",
                supportsSuspendResume: true
            )
        }
    }

    public func runWorkflow(
        id: String,
        modelTier: ModelTier,
        workspacePath: String? = nil
    ) async throws -> WorkflowRunResult {
        // 1. Create a run to obtain its id.
        let createOutput = try await call { try await api.createWorkflowRun(
            .init(
                path: .init(id: id),
                body: .json(OpenAPIObjectContainer())
            )
        ) }
        let runId = try createOutput.ok.body.json.runId

        // 2. Start the run (native `start` is fire-and-forget).
        let startBody = Components.Schemas.WorkflowStartRequest(
            inputData: .init(modelTier: modelTier, workspacePath: workspacePath)
        )
        _ = try await call { try await api.startWorkflow(
            .init(
                path: .init(id: id),
                query: .init(runId: runId),
                body: .json(startBody)
            )
        ) }

        // 3. Poll until the run reaches a terminal/suspended state.
        return try await pollWorkflowRun(id: id, runId: runId)
    }

    public func resumeWorkflow(
        id: String,
        runId: String,
        stepId: String,
        approved: Bool,
        customTitle: String? = nil
    ) async throws -> WorkflowRunResult {
        let body = Components.Schemas.WorkflowResumeRequest(
            step: stepId,
            resumeData: .init(approved: approved, customTitle: customTitle)
        )
        _ = try await call { try await api.resumeWorkflow(
            .init(
                path: .init(id: id),
                query: .init(runId: runId),
                body: .json(body)
            )
        ) }
        return try await pollWorkflowRun(id: id, runId: runId)
    }

    /// Polls `GET /workflows/:id/runs/:runId` until the run leaves the running
    /// state, then maps the native run record onto `WorkflowRunResult`.
    private func pollWorkflowRun(
        id: String,
        runId: String,
        attempts: Int = 120,
        intervalNanos: UInt64 = 500_000_000
    ) async throws -> WorkflowRunResult {
        var last: Components.Schemas.WorkflowRunResponse?
        for attempt in 0..<attempts {
            let output = try await call { try await api.getWorkflowRun(
                .init(path: .init(id: id, runId: runId))
            ) }
            let run = try output.ok.body.json
            last = run
            let status = run.status ?? ""
            let terminal = ["success", "failed", "canceled", "cancelled",
                            "suspended", "paused", "waiting", "pending"]
            if terminal.contains(status) && status != "pending" && status != "waiting" {
                return WorkflowRunResult(
                    runId: run.runId ?? runId,
                    workflowId: id,
                    status: status,
                    suspendPayload: run.payload,
                    result: run.result,
                    error: run.error
                )
            }
            if attempt < attempts - 1 {
                try await Task.sleep(nanoseconds: intervalNanos)
            }
        }
        return WorkflowRunResult(
            runId: last?.runId ?? runId,
            workflowId: id,
            status: last?.status ?? "running",
            suspendPayload: last?.payload,
            result: last?.result,
            error: last?.error
        )
    }

    // MARK: - Mastra RAG Knowledge Base

    public func listRagDocuments(limit: Int = 100) async throws -> (stats: RagStats, documents: [RagDocumentSummary]) {
        let output = try await call { try await api.listRagDocuments(
            .init(query: .init(limit: limit))
        ) }
        let decoded = try output.ok.body.json
        return (decoded.stats, decoded.documents)
    }

    public func ingestRagPath(path: String, recursive: Bool = true, maxFiles: Int = 60) async throws -> RagIngestPathResult {
        let body = RagIngestRequest(path: path, recursive: recursive, maxFiles: maxFiles)
        let output = try await call { try await api.ingestRag(.init(body: .json(body))) }
        switch try output.ok.body.json {
        case .RagIngestPathResult(let result):
            return result
        case .RagIngestTextResult:
            throw URLError(.cannotParseResponse)
        }
    }

    public func ingestRagText(title: String, content: String, docType: String = "markdown") async throws -> RagIngestTextResult {
        guard let parsedDocType = RagDocType(rawValue: docType) else {
            throw OmniRequestValidationError(
                field: "docType",
                reason: "must be one of markdown, text, json, html"
            )
        }
        let body = RagIngestRequest(
            title: title,
            content: content,
            docType: parsedDocType
        )
        let output = try await call { try await api.ingestRag(.init(body: .json(body))) }
        switch try output.ok.body.json {
        case .RagIngestTextResult(let result):
            return result
        case .RagIngestPathResult:
            throw URLError(.cannotParseResponse)
        }
    }

    public func queryRag(query: String, topK: Int = 5) async throws -> [RagSearchHit] {
        let body = RagQueryRequest(query: query, topK: topK)
        let output = try await call { try await api.queryRag(.init(body: .json(body))) }
        return try output.ok.body.json.results
    }

    public func deleteRagDocument(id: String) async throws {
        // Generated client path-parameter encoding percent-encodes the id
        // exactly once, so document ids containing `/` or `%` stay a single
        // path segment without double encoding.
        _ = try await call { try await api.deleteRagDocument(.init(path: .init(id: id))) }
    }

    // MARK: - Mastra Agent Network, Evals & OTel Telemetry

    public func listNetworkAgents() async throws -> [SpecialistAgentInfo] {
        let output = try await call { try await api.listNetworkAgents(.init()) }
        return try output.ok.body.json.agents
    }

    public func runNetworkTask(task: String, modelTier: ModelTier) async throws -> AgentNetworkRunResult {
        let body = NetworkRunRequest(task: task, modelTier: modelTier)
        let output = try await call { try await api.runNetworkTask(.init(body: .json(body))) }
        return try output.ok.body.json
    }

    public func getEvalsSummary(limit: Int = 20) async throws -> EvalSummary {
        let output = try await call { try await api.getEvalsSummary(
            .init(query: .init(limit: limit))
        ) }
        return try output.ok.body.json
    }

    /// Native observability traces (`GET /api/mastra/observability/traces`) plus
    /// the server's real observability configuration. Spans and the summary are
    /// decoded in their native Mastra shapes; nothing is synthesized client-side.
    public func getTelemetryTraces(limit: Int = 30) async throws -> (summary: TelemetrySummary, spans: [TelemetrySpanRecord]) {
        async let tracesOutput = try await call {
            try await api.getTelemetryTraces(.init(query: .init(perPage: limit)))
        }
        async let configOutput = try await call {
            try await api.getObservabilitySummary(.init())
        }

        let traces = try await tracesOutput
        let configOutputValue = try await configOutput
        let spans = try traces.ok.body.json.spans ?? []
        let config = try configOutputValue.ok.body.json
        let errorCount = spans.filter { $0.status == "error" }.count
        let avgDurationMs = spans.isEmpty
            ? 0
            : Int(spans.map(\.durationMs).reduce(0, +) / Double(spans.count))

        var byOperation: [String: JSONValue] = [:]
        for (spanType, group) in Dictionary(grouping: spans, by: \.spanType) {
            let groupErrors = group.filter { $0.status == "error" }.count
            let groupAvg = group.isEmpty
                ? 0
                : Int(group.map(\.durationMs).reduce(0, +) / Double(group.count))
            byOperation[spanType] = .object([
                "count": .number(Double(group.count)),
                "avgDurationMs": .number(Double(groupAvg)),
                "errorCount": .number(Double(groupErrors)),
            ])
        }

        let summary = TelemetrySummary(
            serviceName: config.serviceName ?? "matrix-agent",
            otelEnabled: config.otelEnabled ?? false,
            otlpEndpoint: config.otlpEndpoint,
            totalSpans: spans.count,
            errorCount: errorCount,
            avgDurationMs: avgDurationMs,
            byOperation: byOperation
        )
        return (summary, spans)
    }

    // MARK: - Agent-server Log Streams (~/Library/Logs/matrix-agent)

    /// Catalog of agent-server log files (manual-start combined log plus the
    /// launchd stdout/stderr pair). Mirrors client-sdk `getLogsCatalog`.
    public func getLogsCatalog() async throws -> LogsCatalog {
        let output = try await call { try await api.getLogsCatalog(.init()) }
        return try output.ok.body.json
    }

    /// Tail of one agent-server log stream. The server caps the window
    /// (at most 5000 lines, at least 50). Mirrors client-sdk `getLogTail`.
    public func getLogTail(stream: String, lines: Int = 500) async throws -> LogTailResponse {
        let output = try await call { try await api.getLogTail(
            .init(query: .init(stream: stream, lines: lines))
        ) }
        return try output.ok.body.json
    }
}
