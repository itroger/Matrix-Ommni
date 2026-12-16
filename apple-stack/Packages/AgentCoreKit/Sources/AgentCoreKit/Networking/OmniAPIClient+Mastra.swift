import Foundation

extension OmniAPIClient {
    // MARK: - Mastra Memory (Working Memory + pgvector Semantic Recall)

    // Working memory + semantic recall are served natively at
    // `/api/mastra/memory/*`; the working-memory anchor thread and resource id
    // are fixed by the server's Matrix memory engine.

    public func getWorkingMemory() async throws -> String {
        struct Response: Decodable { let workingMemory: String? }
        let response: Response = try await request(
            "api/mastra/memory/threads/\(Self.workingMemoryThreadId)/working-memory",
            queryItems: [
                URLQueryItem(name: "agentId", value: Self.matrixAgentId),
                URLQueryItem(name: "resourceId", value: Self.matrixResourceId),
            ]
        )
        return response.workingMemory ?? ""
    }

    public func updateWorkingMemory(_ content: String) async throws {
        struct Payload: Encodable { let workingMemory: String; let resourceId: String }
        try await sendJSON(
            "api/mastra/memory/threads/\(Self.workingMemoryThreadId)/working-memory",
            queryItems: [
                URLQueryItem(name: "agentId", value: Self.matrixAgentId),
                URLQueryItem(name: "resourceId", value: Self.matrixResourceId),
            ],
            body: Payload(workingMemory: content, resourceId: Self.matrixResourceId)
        )
    }

    public func searchMemories(query: String, limit: Int = 8) async throws -> [MemorySearchHit] {
        struct Response: Decodable { let results: [MemorySearchHit]? }
        let response: Response = try await request(
            "api/mastra/memory/search",
            queryItems: [
                URLQueryItem(name: "agentId", value: Self.matrixAgentId),
                URLQueryItem(name: "searchQuery", value: query),
                URLQueryItem(name: "resourceId", value: Self.matrixResourceId),
                URLQueryItem(name: "limit", value: String(limit)),
            ]
        )
        return response.results ?? []
    }

    // MARK: - Mastra vNext Workflows (with suspend/resume)

    // Workflow orchestration is served natively at `/api/mastra/workflows/*`:
    // create-run → start/resume (fire-and-forget) → poll the run result.

    /// Native `GET /workflows` returns a record keyed by workflow id; map it to
    /// the Matrix `WorkflowSummary` shape.
    public func listWorkflows() async throws -> [WorkflowSummary] {
        struct Info: Decodable { let name: String?; let description: String? }
        let record: [String: Info] = try await request("api/mastra/workflows")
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
        struct CreateRunResponse: Decodable { let runId: String }
        struct InputData: Encodable { let modelTier: ModelTier; let workspacePath: String? }
        struct StartPayload: Encodable { let inputData: InputData }

        // 1. Create a run to obtain its id.
        let createResponse: CreateRunResponse = try await request(
            "api/mastra/workflows/\(id)/create-run",
            body: [String: String]()
        )
        let runId = createResponse.runId

        // 2. Start the run (native `start` is fire-and-forget).
        try await sendJSON(
            "api/mastra/workflows/\(id)/start",
            queryItems: [URLQueryItem(name: "runId", value: runId)],
            body: StartPayload(
                inputData: InputData(modelTier: modelTier, workspacePath: workspacePath)
            )
        )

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
        struct ResumeData: Encodable {
            let approved: Bool
            let customTitle: String?
        }
        struct Payload: Encodable {
            let step: String
            let resumeData: ResumeData
        }
        try await sendJSON(
            "api/mastra/workflows/\(id)/resume",
            queryItems: [URLQueryItem(name: "runId", value: runId)],
            body: Payload(
                step: stepId,
                resumeData: ResumeData(approved: approved, customTitle: customTitle)
            )
        )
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
        struct NativeRun: Decodable {
            let runId: String?
            let status: String?
            let result: WorkflowRunOutput?
            let payload: WorkflowSuspendPayload?
            let error: String?
        }
        var last: NativeRun?
        for attempt in 0..<attempts {
            let run: NativeRun = try await request(
                "api/mastra/workflows/\(id)/runs/\(runId)"
            )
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
        struct Response: Decodable {
            let stats: RagStats
            let documents: [RagDocumentSummary]
        }
        let decoded: Response = try await request(
            "api/mastra/matrix/rag/documents",
            queryItems: [URLQueryItem(name: "limit", value: String(limit))]
        )
        return (decoded.stats, decoded.documents)
    }

    public func ingestRagPath(path: String, recursive: Bool = true, maxFiles: Int = 60) async throws -> RagIngestPathResult {
        struct Payload: Encodable {
            let path: String
            let recursive: Bool
            let maxFiles: Int
        }
        return try await request(
            "api/mastra/matrix/rag/ingest",
            body: Payload(path: path, recursive: recursive, maxFiles: maxFiles)
        )
    }

    public func ingestRagText(title: String, content: String, docType: String = "markdown") async throws -> RagIngestTextResult {
        struct Payload: Encodable {
            let title: String
            let content: String
            let docType: String
        }
        return try await request(
            "api/mastra/matrix/rag/ingest",
            body: Payload(title: title, content: content, docType: docType)
        )
    }

    public func queryRag(query: String, topK: Int = 5) async throws -> [RagSearchHit] {
        struct Payload: Encodable {
            let query: String
            let topK: Int
        }
        struct Response: Decodable {
            let results: [RagSearchHit]
        }
        let response: Response = try await request(
            "api/mastra/matrix/rag/query",
            body: Payload(query: query, topK: topK)
        )
        return response.results
    }

    public func deleteRagDocument(id: String) async throws {
        // Document ids may contain `/` or `%` (e.g. path-like ids). Build the
        // URL through `percentEncodedPath` so the id is encoded exactly once:
        // `appendingPathComponent` would re-encode `%` (double encoding) and
        // split `/` into path segments, making the delete 404 every time.
        guard var components = URLComponents(
            url: config.baseURL,
            resolvingAgainstBaseURL: false
        ) else {
            throw URLError(.badURL)
        }
        let pathAllowedExcludingSlash = CharacterSet.urlPathAllowed.subtracting(
            CharacterSet(charactersIn: "/")
        )
        let encoded = id.addingPercentEncoding(withAllowedCharacters: pathAllowedExcludingSlash) ?? id
        let basePath = components.percentEncodedPath.hasSuffix("/")
            ? String(components.percentEncodedPath.dropLast())
            : components.percentEncodedPath
        components.percentEncodedPath = "\(basePath)/api/mastra/matrix/rag/documents/\(encoded)"
        guard let url = components.url else {
            throw URLError(.badURL)
        }
        var request = URLRequest(url: url)
        request.httpMethod = "DELETE"
        applyAuth(&request)
        let (data, response) = try await session.data(for: request)
        try validateHTTP(response, data: data)
    }

    // MARK: - Mastra Agent Network, Evals & OTel Telemetry

    public func listNetworkAgents() async throws -> [SpecialistAgentInfo] {
        struct Response: Decodable { let agents: [SpecialistAgentInfo] }
        let response: Response = try await request("api/mastra/matrix/network/agents")
        return response.agents
    }

    public func runNetworkTask(task: String, modelTier: ModelTier) async throws -> AgentNetworkRunResult {
        struct Payload: Encodable {
            let task: String
            let modelTier: ModelTier
        }
        return try await request(
            "api/mastra/matrix/network/run",
            body: Payload(task: task, modelTier: modelTier)
        )
    }

    public func getEvalsSummary(limit: Int = 20) async throws -> EvalSummary {
        return try await request(
            "api/mastra/matrix/evals",
            queryItems: [URLQueryItem(name: "limit", value: String(limit))]
        )
    }

    /// Native observability traces (`GET /api/mastra/observability/traces`) plus
    /// the server's real observability configuration. Spans and the summary are
    /// decoded in their native Mastra shapes; nothing is synthesized client-side.
    public func getTelemetryTraces(limit: Int = 30) async throws -> (summary: TelemetrySummary, spans: [TelemetrySpanRecord]) {
        struct NativeResponse: Decodable { let spans: [TelemetrySpanRecord]? }
        struct ConfigResponse: Decodable {
            let serviceName: String?
            let otelEnabled: Bool?
            let otlpEndpoint: String?
        }

        async let tracesRequest: NativeResponse = request(
            "api/mastra/observability/traces",
            queryItems: [URLQueryItem(name: "perPage", value: String(limit))]
        )
        async let configRequest: ConfigResponse = request(
            "api/mastra/matrix/observability/summary"
        )

        let response = try await tracesRequest
        let config = try await configRequest
        let spans = response.spans ?? []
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
        try await request("api/mastra/matrix/logs")
    }

    /// Tail of one agent-server log stream. The server caps the window
    /// (at most 5000 lines, at least 50). Mirrors client-sdk `getLogTail`.
    public func getLogTail(stream: String, lines: Int = 500) async throws -> LogTailResponse {
        return try await request(
            "api/mastra/matrix/logs/tail",
            queryItems: [
                URLQueryItem(name: "stream", value: stream),
                URLQueryItem(name: "lines", value: String(lines)),
            ]
        )
    }

}
