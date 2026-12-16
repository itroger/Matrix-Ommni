import CoreImage
import Foundation
import HuggingFace
import MLXLLM
import MLXLMCommon
import MLXHuggingFace
import MLXVLM
import Tokenizers

// MARK: - Request parsing

public enum ChatRequestError: Error, CustomStringConvertible {
    case invalidRequest(String)

    public var description: String {
        switch self {
        case .invalidRequest(let message): return message
        }
    }
}

struct OpenAIToolCallPayload: Sendable {
    var id: String
    var name: String
    var arguments: JSONPayload
}

struct OpenAIMessagePayload: Sendable {
    var role: String
    var text: String
    var images: [String]
    var audios: [(data: String, format: String)]
    var toolCallId: String?
    var name: String?
    var toolCalls: [OpenAIToolCallPayload]
}

struct ChatCompletionRequestPayload: Sendable {
    var model: String?
    var messages: [OpenAIMessagePayload]
    var stream: Bool
    var includeUsage: Bool
    var maxTokens: Int?
    var temperature: Double?
    var topP: Double?
    var topK: Int?
    var minP: Double?
    var seed: UInt64?
    var repetitionPenalty: Double?
    var repetitionContextSize: Int?
    var presencePenalty: Double?
    var frequencyPenalty: Double?
    var stop: [String]
    var tools: [JSONPayload]

    static func parse(body: Data) throws -> ChatCompletionRequestPayload {
        let root: JSONPayload
        do {
            root = try JSONDecoder().decode(JSONPayload.self, from: body)
        } catch {
            throw ChatRequestError.invalidRequest("Request body is not valid JSON: \(error.localizedDescription)")
        }
        guard let object = root.objectValue else {
            throw ChatRequestError.invalidRequest("Request body must be a JSON object")
        }
        guard let rawMessages = object["messages"]?.arrayValue, !rawMessages.isEmpty else {
            throw ChatRequestError.invalidRequest("messages is required and must be a non-empty array")
        }
        var messages: [OpenAIMessagePayload] = []
        for (index, raw) in rawMessages.enumerated() {
            guard let message = raw.objectValue else {
                throw ChatRequestError.invalidRequest("messages[\(index)] must be an object")
            }
            let role = message["role"]?.stringValue ?? "user"
            var images: [String] = []
            var audios: [(String, String)] = []
            if let content = message["content"] {
                if let parts = content.arrayValue {
                    for part in parts {
                        guard let partObject = part.objectValue else { continue }
                        let type = partObject["type"]?.stringValue ?? ""
                        if type == "image_url" {
                            if let imageObject = partObject["image_url"]?.objectValue,
                                let url = imageObject["url"]?.stringValue
                            {
                                images.append(url)
                            } else if let url = partObject["image_url"]?.stringValue {
                                images.append(url)
                            } else if let url = partObject["url"]?.stringValue {
                                images.append(url)
                            }
                        } else if type == "input_audio" || type == "audio" {
                            let audioObject = partObject["input_audio"]?.objectValue
                                ?? partObject["audio"]?.objectValue ?? partObject
                            if let data = audioObject["data"]?.stringValue {
                                let format = audioObject["format"]?.stringValue ?? "wav"
                                audios.append((data, format))
                            }
                        } else if type == "image" {
                            if let source = partObject["source"]?.objectValue,
                                let data = source["data"]?.stringValue
                            {
                                let mediaType = source["media_type"]?.stringValue ?? "image/png"
                                images.append("data:\(mediaType);base64,\(data)")
                            } else if let url = partObject["url"]?.stringValue {
                                images.append(url)
                            }
                        }
                    }
                }
            }
            var toolCalls: [OpenAIToolCallPayload] = []
            if let rawCalls = message["tool_calls"]?.arrayValue {
                for (callIndex, rawCall) in rawCalls.enumerated() {
                    guard let callObject = rawCall.objectValue,
                        let function = callObject["function"]?.objectValue,
                        let name = function["name"]?.stringValue
                    else {
                        throw ChatRequestError.invalidRequest(
                            "messages[\(index)].tool_calls[\(callIndex)] is missing function.name")
                    }
                    let id = callObject["id"]?.stringValue ?? "call_\(index)_\(callIndex)"
                    let arguments: JSONPayload
                    if let rawArguments = function["arguments"] {
                        switch rawArguments {
                        case .string(let text):
                            let data = Data(text.utf8)
                            arguments = (try? JSONDecoder().decode(JSONPayload.self, from: data)) ?? .object([:])
                        default:
                            arguments = rawArguments
                        }
                    } else {
                        arguments = .object([:])
                    }
                    toolCalls.append(OpenAIToolCallPayload(id: id, name: name, arguments: arguments))
                }
            }
            let text = message["content"]?.textContent ?? ""
            messages.append(
                OpenAIMessagePayload(
                    role: role,
                    text: text,
                    images: images,
                    audios: audios.map { (data: $0.0, format: $0.1) },
                    toolCallId: message["tool_call_id"]?.stringValue,
                    name: message["name"]?.stringValue,
                    toolCalls: toolCalls))
        }

        let stream = object["stream"]?.boolValue ?? false
        let includeUsage = object["stream_options"]?["include_usage"]?.boolValue ?? false
        let maxTokens =
            object["max_completion_tokens"]?.intValue ?? object["max_tokens"]?.intValue
        var stop: [String] = []
        if let rawStop = object["stop"] {
            if let single = rawStop.stringValue {
                stop = [single]
            } else if let list = rawStop.arrayValue {
                stop = list.compactMap { $0.stringValue }.filter { !$0.isEmpty }
            }
        }
        let tools = object["tools"]?.arrayValue ?? []
        return ChatCompletionRequestPayload(
            model: object["model"]?.stringValue,
            messages: messages,
            stream: stream,
            includeUsage: includeUsage,
            maxTokens: maxTokens,
            temperature: object["temperature"]?.doubleValue,
            topP: object["top_p"]?.doubleValue,
            topK: object["top_k"]?.intValue,
            minP: object["min_p"]?.doubleValue,
            seed: object["seed"]?.intValue.map { UInt64(max(0, $0)) },
            repetitionPenalty: object["repetition_penalty"]?.doubleValue,
            repetitionContextSize: object["repetition_context_size"]?.intValue,
            presencePenalty: object["presence_penalty"]?.doubleValue,
            frequencyPenalty: object["frequency_penalty"]?.doubleValue,
            stop: stop,
            tools: tools)
    }
}

// MARK: - Model loading

func toMLXJSONValue(_ payload: JSONPayload) -> MLXLMCommon.JSONValue {
    switch payload {
    case .null: return .null
    case .bool(let value): return .bool(value)
    case .int(let value): return .int(value)
    case .double(let value): return .double(value)
    case .string(let value): return .string(value)
    case .array(let values): return .array(values.map(toMLXJSONValue))
    case .object(let values): return .object(values.mapValues(toMLXJSONValue))
    }
}

actor ChatModelStore {
    let mode: ServerMode
    let modelId: String
    let resolvedDirectory: URL?
    private var container: ModelContainer?
    private var loadTask: Task<ModelContainer, Error>?

    init(mode: ServerMode, modelId: String, resolvedDirectory: URL?) {
        self.mode = mode
        self.modelId = modelId
        self.resolvedDirectory = resolvedDirectory
    }

    var isLoaded: Bool {
        container != nil
    }

    func ensureLoaded() async throws -> ModelContainer {
        if let container { return container }
        if let loadTask {
            return try await loadTask.value
        }
        let mode = self.mode
        let modelId = self.modelId
        let directory = self.resolvedDirectory
        let task = Task.detached(priority: .userInitiated) {
            try await loadChatContainer(mode: mode, modelId: modelId, directory: directory)
        }
        loadTask = task
        do {
            let loaded = try await task.value
            container = loaded
            loadTask = nil
            return loaded
        } catch {
            loadTask = nil
            throw error
        }
    }

    func unload() {
        loadTask?.cancel()
        loadTask = nil
        container = nil
    }
}

/// Some MLX vision checkpoints (e.g. FLUX 3 Klein PUP) ship a
/// `preprocessor_config.json` with image processor fields but no
/// `processor_class`, alongside a `processor_config.json` that declares the
/// processor class. mlx-swift-lm reads only the preprocessor file when both
/// exist, so we create a lightweight symlink overlay with a merged
/// `preprocessor_config.json` without copying or redownloading any weights.
private func prepareVLMProcessorOverlay(for directory: URL, modelId: String) throws -> URL {
    let fileManager = FileManager.default
    let preprocessor = directory.appendingPathComponent("preprocessor_config.json")
    let processor = directory.appendingPathComponent("processor_config.json")
    guard fileManager.fileExists(atPath: preprocessor.path),
        fileManager.fileExists(atPath: processor.path)
    else { return directory }
    guard var preJSON = (try? Data(contentsOf: preprocessor)).flatMap({
        try? JSONSerialization.jsonObject(with: $0) as? [String: Any]
    }) else { return directory }
    if preJSON["processor_class"] != nil { return directory }
    guard let procJSON = (try? Data(contentsOf: processor)).flatMap({
        try? JSONSerialization.jsonObject(with: $0) as? [String: Any]
    }), let processorClass = procJSON["processor_class"] else { return directory }
    preJSON["processor_class"] = processorClass

    let safeModel = modelId.replacingOccurrences(of: "/", with: "--")
    let overlayRoot = URL(fileURLWithPath: NSHomeDirectory())
        .appendingPathComponent("Library/Caches/mlx-swift-server/overlays")
        .appendingPathComponent("\(safeModel)-\(directory.lastPathComponent)")
    try fileManager.createDirectory(at: overlayRoot, withIntermediateDirectories: true)
    let entries = try fileManager.contentsOfDirectory(
        at: directory, includingPropertiesForKeys: nil)
    for entry in entries where entry.lastPathComponent != "preprocessor_config.json" {
        let target = overlayRoot.appendingPathComponent(entry.lastPathComponent)
        if !fileManager.fileExists(atPath: target.path) {
            try fileManager.createSymbolicLink(at: target, withDestinationURL: entry)
        }
    }
    let mergedData = try JSONSerialization.data(withJSONObject: preJSON, options: [.prettyPrinted, .sortedKeys])
    try mergedData.write(
        to: overlayRoot.appendingPathComponent("preprocessor_config.json"), options: .atomic)
    return overlayRoot
}

func loadChatContainer(mode: ServerMode, modelId: String, directory: URL?) async throws -> ModelContainer {
    let started = Date()
    let configuration: ModelConfiguration
    if let directory {
        let loadDirectory: URL
        if mode == .vlm {
            loadDirectory = try prepareVLMProcessorOverlay(for: directory, modelId: modelId)
        } else {
            loadDirectory = directory
        }
        configuration = ModelConfiguration(directory: loadDirectory)
    } else {
        configuration = ModelConfiguration(id: modelId)
    }
    logInfo("loading \(mode.rawValue) model \(modelId) from \(directory?.path ?? "Hugging Face hub")...")
    let container: ModelContainer
    switch mode {
    case .text:
        container = try await LLMModelFactory.shared.loadContainer(
            from: #hubDownloader(), using: #huggingFaceTokenizerLoader(),
            configuration: configuration)
    case .vlm:
        container = try await VLMModelFactory.shared.loadContainer(
            from: #hubDownloader(), using: #huggingFaceTokenizerLoader(),
            configuration: configuration)
    case .embeddings:
        fatalError("embeddings use EmbeddingService")
    }
    let elapsed = String(format: "%.1f", Date().timeIntervalSince(started))
    logInfo("loaded \(modelId) in \(elapsed)s")
    return container
}

// MARK: - Stop sequence filtering

struct StopSequenceFilter {
    let sequences: [String]
    private var buffer = ""
    private(set) var didStop = false

    init(sequences: [String]) {
        self.sequences = sequences.filter { !$0.isEmpty }
    }

    mutating func process(_ text: String) -> String {
        guard !sequences.isEmpty, !didStop else { return text }
        buffer += text
        var earliestIndex: String.Index?
        for sequence in sequences {
            if let range = buffer.range(of: sequence) {
                if earliestIndex == nil || range.lowerBound < earliestIndex! {
                    earliestIndex = range.lowerBound
                }
            }
        }
        if let stopIndex = earliestIndex {
            didStop = true
            let output = String(buffer[..<stopIndex])
            buffer = ""
            return output
        }
        let maxSuffix = sequences.map(\.count).max() ?? 0
        let safeCount = buffer.count - max(0, maxSuffix - 1)
        guard safeCount > 0 else { return "" }
        let splitIndex = buffer.index(buffer.startIndex, offsetBy: safeCount)
        let safe = String(buffer[..<splitIndex])
        buffer = String(buffer[splitIndex...])
        return safe
    }

    mutating func finish() -> String {
        guard !sequences.isEmpty else { return "" }
        let remaining = didStop ? "" : buffer
        buffer = ""
        return remaining
    }
}

// MARK: - Chat service

struct ChatDelta: Sendable {
    var content: String?
    var reasoning: String?
    var toolCall: ToolCall?
}

struct ChatResult: Sendable {
    var content = ""
    var reasoning = ""
    var toolCalls: [ToolCall] = []
    var info: GenerateCompletionInfo?
    var finishReason = "stop"
}

actor AsyncGate {
    private var locked = false
    private var waiters: [CheckedContinuation<Void, Never>] = []

    func lock() async {
        if !locked {
            locked = true
            return
        }
        await withCheckedContinuation { continuation in
            waiters.append(continuation)
        }
    }

    func unlock() {
        if waiters.isEmpty {
            locked = false
        } else {
            let next = waiters.removeFirst()
            next.resume()
        }
    }
}

private func makeChatCompletionChunk(
    id: String, created: Int, modelName: String, delta: JSONPayload,
    finishReason: JSONPayload = .null, choicesOverride: [JSONPayload]? = nil,
    usage: JSONPayload? = nil
) -> JSONPayload {
    var object: [String: JSONPayload] = [
        "id": .string(id),
        "object": .string("chat.completion.chunk"),
        "created": .int(created),
        "model": .string(modelName),
    ]
    if let choicesOverride {
        object["choices"] = .array(choicesOverride)
    } else {
        object["choices"] = .array([
            .object([
                "index": .int(0),
                "delta": delta,
                "finish_reason": finishReason,
            ])
        ])
    }
    if let usage { object["usage"] = usage }
    return .object(object)
}

private final class ChatStreamEmitter: @unchecked Sendable {
    private let writer: HTTPStreamWriter
    private let id: String
    private let created: Int
    private let modelName: String
    private let includeUsage: Bool
    private let lock = NSLock()
    private var emittedRole = false
    private var toolCallIndex = 0

    init(
        writer: HTTPStreamWriter, id: String, created: Int, modelName: String,
        includeUsage: Bool
    ) {
        self.writer = writer
        self.id = id
        self.created = created
        self.modelName = modelName
        self.includeUsage = includeUsage
    }

    private func writeChunk(
        delta: JSONPayload, finishReason: JSONPayload = .null,
        choicesOverride: [JSONPayload]? = nil, usage: JSONPayload? = nil
    ) async {
        let chunk = makeChatCompletionChunk(
            id: id, created: created, modelName: modelName, delta: delta,
            finishReason: finishReason, choicesOverride: choicesOverride, usage: usage)
        await writer.writeSSE(encodeJSONString(chunk))
    }

    func ensureRoleChunk() async {
        let shouldEmit: Bool = {
            lock.lock()
            defer { lock.unlock() }
            if emittedRole { return false }
            emittedRole = true
            return true
        }()
        guard shouldEmit else { return }
        await writeChunk(
            delta: .object([
                "role": .string("assistant"),
                "content": .string(""),
            ]))
    }

    func emit(_ delta: ChatDelta) async {
        if let content = delta.content, !content.isEmpty {
            await ensureRoleChunk()
            await writeChunk(delta: .object(["content": .string(content)]))
        }
        if let reasoning = delta.reasoning, !reasoning.isEmpty {
            await ensureRoleChunk()
            await writeChunk(delta: .object(["reasoning_content": .string(reasoning)]))
        }
        if let call = delta.toolCall {
            await ensureRoleChunk()
            let index: Int = {
                lock.lock()
                defer { lock.unlock() }
                let value = toolCallIndex
                toolCallIndex += 1
                return value
            }()
            let arguments = encodeJSONString(
                toolCallArgumentsPayload(call.function.arguments))
            let toolCallPayload: JSONPayload = .object([
                "index": .int(index),
                "id": .string(call.id ?? "call_\(index)"),
                "type": .string("function"),
                "function": .object([
                    "name": .string(call.function.name),
                    "arguments": .string(arguments),
                ]),
            ])
            await writeChunk(delta: .object(["tool_calls": .array([toolCallPayload])]))
        }
    }

    func finish(result: ChatResult, scope: ChatService) async {
        await ensureRoleChunk()
        let finishReason = result.toolCalls.isEmpty ? result.finishReason : "tool_calls"
        await writeChunk(delta: .object([:]), finishReason: .string(finishReason))
        if includeUsage {
            let usage = await scope.usagePayload(result: result)
            await writeChunk(
                delta: .object([:]), choicesOverride: [], usage: usage)
        }
        await writer.writeSSE("[DONE]")
    }

    func emitError(_ error: Error) async {
        let errorPayload: JSONPayload = .object([
            "error": .object([
                "message": .string("Local MLX generation failed: \(error)"),
                "type": .string("server_error"),
                "param": .null,
                "code": .null,
            ])
        ])
        await writer.writeSSE(encodeJSONString(errorPayload))
        await writer.writeSSE("[DONE]")
    }
}

public actor ChatService {
    let configuration: ServerConfiguration
    let store: ChatModelStore
    let gate = AsyncGate()
    let contextWindow: Int?

    public init(configuration: ServerConfiguration) {
        self.configuration = configuration
        let directory = ModelDirectoryResolver.resolveLocalDirectory(for: configuration.modelId)
        self.contextWindow = configuration.mode == .embeddings
            ? nil : ModelDirectoryResolver.contextWindow(from: directory)
        self.store = ChatModelStore(
            mode: configuration.mode, modelId: configuration.modelId, resolvedDirectory: directory)
    }

    public func preloadIfRequested() async {
        guard configuration.preload else { return }
        Task.detached { [store] in
            do {
                _ = try await store.ensureLoaded()
            } catch {
                logInfo("preload failed: \(error.localizedDescription)")
            }
        }
    }

    public func handle(_ request: HTTPRequest) async -> HTTPResponse {
        switch (request.method, request.path) {
        case ("GET", "/health"):
            let loaded = await store.isLoaded
            return .json(
                .object([
                    "status": .string("ok"),
                    "model": .string(configuration.modelId),
                    "engine": .string("mlx-swift"),
                    "loaded": .bool(loaded),
                    "mode": .string(configuration.mode.rawValue),
                ]))
        case ("GET", "/v1/models"):
            return modelListResponse(loaded: await store.isLoaded)
        case ("POST", "/unload"):
            let wasLoaded = await store.isLoaded
            await store.unload()
            return .json(
                .object([
                    "status": .string("ok"),
                    "unloaded": .bool(wasLoaded),
                    "loaded": .bool(false),
                ]))
        case ("POST", "/v1/chat/completions"):
            return await handleChat(request)
        case ("OPTIONS", _):
            return HTTPResponse(status: 204, headers: ["Allow": "GET, POST, OPTIONS"], body: .bytes(Data()))
        default:
            return .error("Not found: \(request.method) \(request.path)", status: 404, type: "not_found")
        }
    }

    private func modelListResponse(loaded: Bool) -> HTTPResponse {
        var entry: [String: JSONPayload] = [
            "id": .string(configuration.modelId),
            "object": .string("model"),
            "created": .int(Int(Date().timeIntervalSince1970)),
            "owned_by": .string("mlx-swift"),
            "loaded": .bool(loaded),
            "max_output_tokens": .int(configuration.defaultMaxTokens),
            "input_modalities": .array(
                configuration.mode == .vlm
                    ? [.string("text"), .string("image"), .string("audio")]
                    : [.string("text")]),
            "output_modalities": .array([.string("text")]),
            "capabilities": .object([
                "tools": .bool(true),
                "temperature": .bool(true),
            ]),
        ]
        if let contextWindow {
            entry["context_window"] = .int(contextWindow)
        }
        return .json(
            .object([
                "object": .string("list"),
                "data": .array([.object(entry)]),
            ]))
    }

    private func handleChat(_ request: HTTPRequest) async -> HTTPResponse {
        let payload: ChatCompletionRequestPayload
        do {
            payload = try ChatCompletionRequestPayload.parse(body: request.body)
        } catch {
            return .error("\(error)", status: 400)
        }
        if payload.stream {
            return .stream { writer in
                await self.handleStreamingChat(payload, writer: writer)
            }
        }
        await gate.lock()
        do {
            let result = try await self.runChat(payload) { _ in }
            await gate.unlock()
            return self.nonStreamingResponse(for: payload, result: result)
        } catch {
            await gate.unlock()
            return .error("Local MLX generation failed: \(error)", status: 500, type: "server_error")
        }
    }

    private func handleStreamingChat(
        _ payload: ChatCompletionRequestPayload, writer: HTTPStreamWriter
    ) async {
        await gate.lock()
        let emitter = ChatStreamEmitter(
            writer: writer,
            id: "chatcmpl-\(UUID().uuidString.replacingOccurrences(of: "-", with: ""))",
            created: Int(Date().timeIntervalSince1970),
            modelName: payload.model ?? configuration.modelId,
            includeUsage: payload.includeUsage)
        do {
            await emitter.ensureRoleChunk()
            let result = try await self.runChat(payload) { delta in
                await emitter.emit(delta)
            }
            await emitter.finish(result: result, scope: self)
        } catch {
            await emitter.emitError(error)
        }
        await gate.unlock()
    }

    private func runChat(
        _ payload: ChatCompletionRequestPayload,
        onDelta: @escaping @Sendable (ChatDelta) async -> Void
    ) async throws -> ChatResult {
        let container = try await store.ensureLoaded()
        let toolSpecs: [[String: any Sendable]]? = payload.tools.isEmpty
            ? nil : payload.tools.map { tool in
                tool.toSendable() as? [String: any Sendable] ?? [:]
            }
        let prepared = try makeUserInput(payload, toolSpecs: toolSpecs)
        let tempDirectory = prepared.tempDirectory
        defer {
            if let tempDirectory {
                try? FileManager.default.removeItem(at: tempDirectory)
            }
        }
        let preparedInput = prepared.input
        let processor = await container.processor
        let lmInput = try await processor.prepare(input: preparedInput)
        let parameters = makeGenerateParameters(payload)
        let stream = try await container.generate(
            input: lmInput, parameters: parameters, tools: toolSpecs)

        var result = ChatResult()
        var filter = StopSequenceFilter(sequences: payload.stop)
        var stopped = false
        for await event in stream {
            if stopped { break }
            switch event {
            case .chunk(let text):
                let emitted = filter.process(text)
                if !emitted.isEmpty {
                    result.content += emitted
                    await onDelta(ChatDelta(content: emitted))
                }
                if filter.didStop { stopped = true }
            case .reasoning(let text):
                if !text.isEmpty {
                    result.reasoning += text
                    await onDelta(ChatDelta(reasoning: text))
                }
            case .toolCall(let call):
                result.toolCalls.append(call)
                await onDelta(ChatDelta(toolCall: call))
            case .rejectedToolCall(let rejected):
                logInfo("rejected tool call: \(rejected.reason)")
            case .info(let info):
                result.info = info
            case .steering:
                break
            }
        }
        if !stopped {
            let tail = filter.finish()
            if !tail.isEmpty {
                result.content += tail
                await onDelta(ChatDelta(content: tail))
            }
        }
        if let stopReason = result.info?.stopReason {
            switch stopReason {
            case .length: result.finishReason = "length"
            case .cancelled: result.finishReason = "stop"
            default: result.finishReason = "stop"
            }
        }
        if stopped { result.finishReason = "stop" }
        if !result.toolCalls.isEmpty { result.finishReason = "tool_calls" }
        return result
    }

    private func nonStreamingResponse(
        for payload: ChatCompletionRequestPayload, result: ChatResult
    ) -> HTTPResponse {
        let modelName = payload.model ?? configuration.modelId
        var message: [String: JSONPayload] = [
            "role": .string("assistant"),
            "content": .string(result.content),
        ]
        if !result.reasoning.isEmpty {
            message["reasoning_content"] = .string(result.reasoning)
        }
        if !result.toolCalls.isEmpty {
            message["tool_calls"] = .array(
                result.toolCalls.enumerated().map { index, call in
                    let arguments = encodeJSONString(
                        toolCallArgumentsPayload(call.function.arguments))
                    return .object([
                        "id": .string(call.id ?? "call_\(index)"),
                        "type": .string("function"),
                        "function": .object([
                            "name": .string(call.function.name),
                            "arguments": .string(arguments),
                        ]),
                    ])
                })
        }
        let response: JSONPayload = .object([
            "id": .string("chatcmpl-\(UUID().uuidString.replacingOccurrences(of: "-", with: ""))"),
            "object": .string("chat.completion"),
            "created": .int(Int(Date().timeIntervalSince1970)),
            "model": .string(modelName),
            "choices": .array([
                .object([
                    "index": .int(0),
                    "message": .object(message),
                    "finish_reason": .string(result.finishReason),
                ])
            ]),
            "usage": usagePayload(result: result),
        ])
        return .json(response)
    }

    func usagePayload(result: ChatResult) -> JSONPayload {
        let promptTokens = result.info?.totalPromptTokenCount ?? 0
        let completionTokens = result.info?.generationTokenCount ?? 0
        return .object([
            "prompt_tokens": .int(promptTokens),
            "completion_tokens": .int(completionTokens),
            "total_tokens": .int(promptTokens + completionTokens),
        ])
    }

    private func makeGenerateParameters(_ payload: ChatCompletionRequestPayload) -> GenerateParameters {
        let maxTokens = payload.maxTokens ?? configuration.defaultMaxTokens
        var parameters = GenerateParameters(
            maxTokens: max(1, maxTokens),
            temperature: Float(payload.temperature ?? 0.6),
            topP: Float(payload.topP ?? 1.0),
            topK: payload.topK ?? 0,
            minP: Float(payload.minP ?? 0.0),
            repetitionPenalty: payload.repetitionPenalty.map { Float($0) },
            repetitionContextSize: payload.repetitionContextSize ?? 20,
            presencePenalty: payload.presencePenalty.map { Float($0) },
            frequencyPenalty: payload.frequencyPenalty.map { Float($0) },
            seed: payload.seed)
        if let topP = payload.topP, topP > 0, topP < 1 {
            parameters.topP = Float(topP)
        }
        if let minP = payload.minP { parameters.minP = Float(minP) }
        if let presence = payload.presencePenalty { parameters.presencePenalty = Float(presence) }
        if let frequency = payload.frequencyPenalty { parameters.frequencyPenalty = Float(frequency) }
        return parameters
    }

    private struct PreparedInput {
        var input: UserInput
        var tempDirectory: URL?
    }

    private func makeUserInput(
        _ payload: ChatCompletionRequestPayload, toolSpecs: [[String: any Sendable]]?
    ) throws -> PreparedInput {
        var chatMessages: [Chat.Message] = []
        var tempDirectory: URL?
        for (index, message) in payload.messages.enumerated() {
            let role = message.role.lowercased()
            switch role {
            case "system", "developer":
                chatMessages.append(.system(message.text))
            case "user":
                var images: [UserInput.Image] = []
                for rawImage in message.images {
                    let data = try decodeDataURL(rawImage)
                    guard let ciImage = CIImage(data: data) else {
                        throw ChatRequestError.invalidRequest(
                            "messages[\(index)] contains an image that could not be decoded")
                    }
                    images.append(.ciImage(ciImage))
                }
                var audios: [UserInput.Audio] = []
                for audio in message.audios {
                    let data = try decodeBase64(audio.data)
                    if tempDirectory == nil {
                        let dir = FileManager.default.temporaryDirectory
                            .appendingPathComponent("mlx-swift-server-\(UUID().uuidString)")
                        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
                        tempDirectory = dir
                    }
                    let url = tempDirectory!.appendingPathComponent("audio-\(index)-\(UUID().uuidString).\(audio.format)")
                    try data.write(to: url)
                    audios.append(.url(url))
                }
                chatMessages.append(
                    .user(message.text, images: images, audios: audios))
            case "assistant":
                let calls = message.toolCalls.map { call -> ToolCall in
                    let arguments = call.arguments.objectValue ?? [:]
                    return ToolCall(
                        function: ToolCall.Function(
                            name: call.name,
                            arguments: arguments.mapValues(toMLXJSONValue)),
                        id: call.id)
                }
                chatMessages.append(
                    Chat.Message(
                        role: .assistant,
                        content: message.text,
                        tool: calls.isEmpty ? nil : .calls(calls)))
            case "tool":
                chatMessages.append(
                    Chat.Message(
                        role: .tool,
                        content: message.text,
                        tool: .result(id: message.toolCallId ?? "", name: message.name)))
            default:
                chatMessages.append(.user(message.text))
            }
        }
        return PreparedInput(
            input: UserInput(chat: chatMessages, tools: toolSpecs),
            tempDirectory: tempDirectory)
    }

    private func decodeDataURL(_ url: String) throws -> Data {
        if url.hasPrefix("data:") {
            guard let comma = url.firstIndex(of: ",") else {
                throw ChatRequestError.invalidRequest("Invalid data URL")
            }
            let meta = url[url.index(url.startIndex, offsetBy: 5)..<comma]
            let payload = String(url[url.index(after: comma)...])
            if meta.lowercased().contains(";base64") {
                return try decodeBase64(payload)
            }
            guard let decoded = payload.removingPercentEncoding, let data = decoded.data(using: .utf8) else {
                throw ChatRequestError.invalidRequest("Invalid percent-encoded data URL")
            }
            return data
        }
        if url.hasPrefix("file://"), let parsed = URL(string: url) {
            return try Data(contentsOf: parsed)
        }
        throw ChatRequestError.invalidRequest(
            "Only data: and file: image URLs are supported by the local MLX Swift server")
    }

    private func decodeBase64(_ value: String) throws -> Data {
        let cleaned = value.filter { !$0.isWhitespace }
        guard let data = Data(base64Encoded: cleaned) else {
            throw ChatRequestError.invalidRequest("Invalid base64 payload")
        }
        return data
    }
}

private func toolCallArgumentsPayload(_ arguments: [String: MLXLMCommon.JSONValue]) -> JSONPayload {
    func convert(_ value: MLXLMCommon.JSONValue) -> JSONPayload {
        switch value {
        case .null: return .null
        case .bool(let bool): return .bool(bool)
        case .int(let int): return .int(int)
        case .double(let double): return .double(double)
        case .string(let string): return .string(string)
        case .array(let array): return .array(array.map(convert))
        case .object(let object): return .object(object.mapValues(convert))
        }
    }
    return .object(arguments.mapValues(convert))
}
