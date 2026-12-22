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

struct ResponsesRequestPayload: Sendable {
    var model: String?
    var messages: [OpenAIMessagePayload]
    var stream: Bool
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

    static func parse(body: Data) throws -> ResponsesRequestPayload {
        let root: JSONPayload
        do {
            root = try JSONDecoder().decode(JSONPayload.self, from: body)
        } catch {
            throw ChatRequestError.invalidRequest("Request body is not valid JSON: \(error.localizedDescription)")
        }
        guard let object = root.objectValue else {
            throw ChatRequestError.invalidRequest("Request body must be a JSON object")
        }
        var messages: [OpenAIMessagePayload] = []
        if let instructions = object["instructions"]?.stringValue, !instructions.isEmpty {
            messages.append(
                OpenAIMessagePayload(
                    role: "system",
                    text: instructions,
                    images: [],
                    audios: [],
                    toolCallId: nil,
                    name: nil,
                    toolCalls: []))
        }
        guard let rawInput = object["input"] else {
            throw ChatRequestError.invalidRequest("input is required")
        }
        if let inputText = rawInput.stringValue {
            messages.append(
                OpenAIMessagePayload(
                    role: "user",
                    text: inputText,
                    images: [],
                    audios: [],
                    toolCallId: nil,
                    name: nil,
                    toolCalls: []))
        } else if let rawItems = rawInput.arrayValue, !rawItems.isEmpty {
            for (index, raw) in rawItems.enumerated() {
                guard let item = raw.objectValue else {
                    throw ChatRequestError.invalidRequest("input[\(index)] must be an object")
                }
                let itemType = item["type"]?.stringValue ?? "message"
                if itemType == "function_call" {
                    guard let name = item["name"]?.stringValue else {
                        throw ChatRequestError.invalidRequest("input[\(index)] function_call is missing name")
                    }
                    let callId = item["call_id"]?.stringValue ?? item["id"]?.stringValue ?? "call_\(index)"
                    let arguments: JSONPayload
                    if let rawArguments = item["arguments"] {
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
                    let toolCall = OpenAIToolCallPayload(id: callId, name: name, arguments: arguments)
                    if let last = messages.last, last.role == "assistant" {
                        messages[messages.count - 1].toolCalls.append(toolCall)
                    } else {
                        messages.append(
                            OpenAIMessagePayload(
                                role: "assistant",
                                text: "",
                                images: [],
                                audios: [],
                                toolCallId: nil,
                                name: nil,
                                toolCalls: [toolCall]))
                    }
                    continue
                }
                if itemType == "function_call_output" {
                    let callId = item["call_id"]?.stringValue ?? ""
                    let outputText = item["output"]?.textContent ?? ""
                    messages.append(
                        OpenAIMessagePayload(
                            role: "tool",
                            text: outputText,
                            images: [],
                            audios: [],
                            toolCallId: callId,
                            name: item["name"]?.stringValue,
                            toolCalls: []))
                    continue
                }
                if itemType == "reasoning" {
                    continue
                }
                let role = item["role"]?.stringValue ?? "user"
                var images: [String] = []
                var audios: [(String, String)] = []
                if let content = item["content"] {
                    if let parts = content.arrayValue {
                        for part in parts {
                            guard let partObject = part.objectValue else { continue }
                            let type = partObject["type"]?.stringValue ?? ""
                            if type == "input_image" || type == "image_url" {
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
                let text = item["content"]?.textContent ?? ""
                messages.append(
                    OpenAIMessagePayload(
                        role: role,
                        text: text,
                        images: images,
                        audios: audios.map { (data: $0.0, format: $0.1) },
                        toolCallId: nil,
                        name: item["name"]?.stringValue,
                        toolCalls: []))
            }
        } else {
            throw ChatRequestError.invalidRequest("input must be a string or a non-empty array")
        }

        let stream = object["stream"]?.boolValue ?? false
        let maxTokens =
            object["max_output_tokens"]?.intValue ?? object["max_tokens"]?.intValue
        var stop: [String] = []
        if let rawStop = object["stop"] {
            if let single = rawStop.stringValue {
                stop = [single]
            } else if let list = rawStop.arrayValue {
                stop = list.compactMap { $0.stringValue }.filter { !$0.isEmpty }
            }
        }
        let rawTools = object["tools"]?.arrayValue ?? []
        let tools: [JSONPayload] = rawTools.compactMap { rawTool -> JSONPayload? in
            guard let toolObj = rawTool.objectValue else { return nil }
            if toolObj["function"] != nil {
                return rawTool
            }
            if toolObj["type"]?.stringValue == "function", let name = toolObj["name"]?.stringValue {
                var fn: [String: JSONPayload] = ["name": .string(name)]
                if let description = toolObj["description"] { fn["description"] = description }
                if let parameters = toolObj["parameters"] { fn["parameters"] = parameters }
                if let strict = toolObj["strict"] { fn["strict"] = strict }
                return .object([
                    "type": .string("function"),
                    "function": .object(fn),
                ])
            }
            return nil
        }
        return ResponsesRequestPayload(
            model: object["model"]?.stringValue,
            messages: messages,
            stream: stream,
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

private func makeResponseObject(
    id: String,
    createdAt: Int,
    modelName: String,
    status: String,
    output: [JSONPayload],
    outputText: String,
    usage: JSONPayload?,
    incompleteReason: String? = nil
) -> JSONPayload {
    var object: [String: JSONPayload] = [
        "id": .string(id),
        "object": .string("response"),
        "created_at": .int(createdAt),
        "status": .string(status),
        "model": .string(modelName),
        "output": .array(output),
        "output_text": .string(outputText),
        "error": .null,
        "incomplete_details": incompleteReason.map { .object(["reason": .string($0)]) } ?? .null,
    ]
    if let usage { object["usage"] = usage }
    return .object(object)
}

private final class ResponseStreamEmitter: @unchecked Sendable {
    private let writer: HTTPStreamWriter
    private let responseId: String
    private let createdAt: Int
    private let modelName: String
    private let lock = NSLock()
    private var sequenceNumber = 0
    private var outputIndex = 0
    private var reasoningItemId: String?
    private var reasoningOutputIndex: Int?
    private var reasoningText = ""
    private var messageItemId: String?
    private var messageOutputIndex: Int?
    private var messageText = ""
    private var completedOutput: [JSONPayload] = []

    init(writer: HTTPStreamWriter, id: String, createdAt: Int, modelName: String) {
        self.writer = writer
        self.responseId = id
        self.createdAt = createdAt
        self.modelName = modelName
    }

    private func nextSequence() -> Int {
        lock.lock()
        defer { lock.unlock() }
        let value = sequenceNumber
        sequenceNumber += 1
        return value
    }

    private func allocateOutputIndex() -> Int {
        lock.lock()
        defer { lock.unlock() }
        let value = outputIndex
        outputIndex += 1
        return value
    }

    private func writeEvent(_ type: String, fields: [String: JSONPayload]) async {
        var payload = fields
        payload["type"] = .string(type)
        payload["sequence_number"] = .int(nextSequence())
        await writer.writeSSE(event: type, payload: encodeJSONString(.object(payload)))
    }

    func start() async {
        let initial = makeResponseObject(
            id: responseId, createdAt: createdAt, modelName: modelName,
            status: "in_progress", output: [], outputText: "", usage: nil)
        await writeEvent("response.created", fields: ["response": initial])
        await writeEvent("response.in_progress", fields: ["response": initial])
    }

    private func ensureReasoningItem() async -> (String, Int) {
        if let id = reasoningItemId, let idx = reasoningOutputIndex {
            return (id, idx)
        }
        let id = "rs_\(UUID().uuidString.replacingOccurrences(of: "-", with: ""))"
        let idx = allocateOutputIndex()
        reasoningItemId = id
        reasoningOutputIndex = idx
        let item: JSONPayload = .object([
            "id": .string(id),
            "type": .string("reasoning"),
            "status": .string("in_progress"),
            "summary": .array([]),
        ])
        await writeEvent(
            "response.output_item.added",
            fields: ["output_index": .int(idx), "item": item])
        await writeEvent(
            "response.reasoning_summary_part.added",
            fields: [
                "item_id": .string(id),
                "output_index": .int(idx),
                "summary_index": .int(0),
                "part": .object(["type": .string("summary_text"), "text": .string("")]),
            ])
        return (id, idx)
    }

    private func closeReasoningItemIfOpen() async {
        guard let id = reasoningItemId, let idx = reasoningOutputIndex else { return }
        let text = reasoningText
        reasoningItemId = nil
        reasoningOutputIndex = nil
        let part: JSONPayload = .object(["type": .string("summary_text"), "text": .string(text)])
        await writeEvent(
            "response.reasoning_summary_text.done",
            fields: [
                "item_id": .string(id),
                "output_index": .int(idx),
                "summary_index": .int(0),
                "text": .string(text),
            ])
        await writeEvent(
            "response.reasoning_summary_part.done",
            fields: [
                "item_id": .string(id),
                "output_index": .int(idx),
                "summary_index": .int(0),
                "part": part,
            ])
        let item: JSONPayload = .object([
            "id": .string(id),
            "type": .string("reasoning"),
            "status": .string("completed"),
            "summary": .array([part]),
        ])
        completedOutput.append(item)
        await writeEvent(
            "response.output_item.done",
            fields: ["output_index": .int(idx), "item": item])
    }

    private func ensureMessageItem() async -> (String, Int) {
        await closeReasoningItemIfOpen()
        if let id = messageItemId, let idx = messageOutputIndex {
            return (id, idx)
        }
        let id = "msg_\(UUID().uuidString.replacingOccurrences(of: "-", with: ""))"
        let idx = allocateOutputIndex()
        messageItemId = id
        messageOutputIndex = idx
        let item: JSONPayload = .object([
            "id": .string(id),
            "type": .string("message"),
            "status": .string("in_progress"),
            "role": .string("assistant"),
            "content": .array([]),
        ])
        await writeEvent(
            "response.output_item.added",
            fields: ["output_index": .int(idx), "item": item])
        await writeEvent(
            "response.content_part.added",
            fields: [
                "item_id": .string(id),
                "output_index": .int(idx),
                "content_index": .int(0),
                "part": .object([
                    "type": .string("output_text"),
                    "text": .string(""),
                    "annotations": .array([]),
                ]),
            ])
        return (id, idx)
    }

    private func closeMessageItemIfOpen() async {
        guard let id = messageItemId, let idx = messageOutputIndex else { return }
        let text = messageText
        messageItemId = nil
        messageOutputIndex = nil
        let part: JSONPayload = .object([
            "type": .string("output_text"),
            "text": .string(text),
            "annotations": .array([]),
        ])
        await writeEvent(
            "response.output_text.done",
            fields: [
                "item_id": .string(id),
                "output_index": .int(idx),
                "content_index": .int(0),
                "text": .string(text),
            ])
        await writeEvent(
            "response.content_part.done",
            fields: [
                "item_id": .string(id),
                "output_index": .int(idx),
                "content_index": .int(0),
                "part": part,
            ])
        let item: JSONPayload = .object([
            "id": .string(id),
            "type": .string("message"),
            "status": .string("completed"),
            "role": .string("assistant"),
            "content": .array([part]),
        ])
        completedOutput.append(item)
        await writeEvent(
            "response.output_item.done",
            fields: ["output_index": .int(idx), "item": item])
    }

    func emit(_ delta: ChatDelta) async {
        if let reasoning = delta.reasoning, !reasoning.isEmpty {
            let (id, idx) = await ensureReasoningItem()
            reasoningText += reasoning
            await writeEvent(
                "response.reasoning_summary_text.delta",
                fields: [
                    "item_id": .string(id),
                    "output_index": .int(idx),
                    "summary_index": .int(0),
                    "delta": .string(reasoning),
                ])
        }
        if let content = delta.content, !content.isEmpty {
            let (id, idx) = await ensureMessageItem()
            messageText += content
            await writeEvent(
                "response.output_text.delta",
                fields: [
                    "item_id": .string(id),
                    "output_index": .int(idx),
                    "content_index": .int(0),
                    "delta": .string(content),
                ])
        }
        if let call = delta.toolCall {
            await closeReasoningItemIfOpen()
            await closeMessageItemIfOpen()
            let idx = allocateOutputIndex()
            let itemId = "fc_\(UUID().uuidString.replacingOccurrences(of: "-", with: ""))"
            let callId = call.id ?? "call_\(idx)"
            let arguments = encodeJSONString(
                toolCallArgumentsPayload(call.function.arguments))
            let addedItem: JSONPayload = .object([
                "id": .string(itemId),
                "type": .string("function_call"),
                "status": .string("in_progress"),
                "call_id": .string(callId),
                "name": .string(call.function.name),
                "arguments": .string(""),
            ])
            await writeEvent(
                "response.output_item.added",
                fields: ["output_index": .int(idx), "item": addedItem])
            await writeEvent(
                "response.function_call_arguments.delta",
                fields: [
                    "item_id": .string(itemId),
                    "output_index": .int(idx),
                    "delta": .string(arguments),
                ])
            await writeEvent(
                "response.function_call_arguments.done",
                fields: [
                    "item_id": .string(itemId),
                    "output_index": .int(idx),
                    "arguments": .string(arguments),
                ])
            let doneItem: JSONPayload = .object([
                "id": .string(itemId),
                "type": .string("function_call"),
                "status": .string("completed"),
                "call_id": .string(callId),
                "name": .string(call.function.name),
                "arguments": .string(arguments),
            ])
            completedOutput.append(doneItem)
            await writeEvent(
                "response.output_item.done",
                fields: ["output_index": .int(idx), "item": doneItem])
        }
    }

    func finish(result: ChatResult, scope: ChatService) async {
        await closeReasoningItemIfOpen()
        await closeMessageItemIfOpen()
        let usage = await scope.usagePayload(result: result)
        let isIncomplete = result.finishReason == "length"
        let response = makeResponseObject(
            id: responseId,
            createdAt: createdAt,
            modelName: modelName,
            status: isIncomplete ? "incomplete" : "completed",
            output: completedOutput,
            outputText: result.content,
            usage: usage,
            incompleteReason: isIncomplete ? "max_output_tokens" : nil)
        await writeEvent(
            isIncomplete ? "response.incomplete" : "response.completed",
            fields: ["response": response])
    }

    func emitError(_ error: Error) async {
        let errorObject: JSONPayload = .object([
            "code": .string("server_error"),
            "message": .string("Local MLX generation failed: \(error)"),
        ])
        await writeEvent("error", fields: ["error": errorObject])
    }
}

/// Input modalities advertised by `/v1/models` for this server/model pair.
func chatInputModalities(mode: ServerMode, modelId: String) -> [JSONPayload] {
    guard mode == .vlm else { return [.string("text")] }
    let normalized = modelId.lowercased()
    if normalized.contains("muse-glimmer") || normalized.contains("muse_glimmer") {
        return [.string("text"), .string("image")]
    }
    return [.string("text"), .string("image"), .string("audio")]
}

public actor ChatService {
    let configuration: ServerConfiguration
    let store: ModelContainerStore<ModelContainer>
    let gate = AsyncGate()
    let contextWindow: Int?
    private var activeRequests = 0

    public init(configuration: ServerConfiguration) {
        self.configuration = configuration
        let directory = ModelDirectoryResolver.resolveLocalDirectory(for: configuration.modelId)
        self.contextWindow = configuration.mode == .embeddings
            ? nil : ModelDirectoryResolver.contextWindow(from: directory)
        let mode = configuration.mode
        let modelId = configuration.modelId
        self.store = ModelContainerStore {
            try await loadChatContainer(mode: mode, modelId: modelId, directory: directory)
        }
    }

    public func preloadIfRequested() async {
        let configuration = self.configuration
        let store = self.store
        preloadModelIfRequested(configuration, label: "preload") {
            _ = try await store.ensureLoaded()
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
                    "busy": .bool(activeRequests > 0),
                    "mode": .string(configuration.mode.rawValue),
                ]))
        case ("GET", "/v1/models"):
            return modelListResponse(loaded: await store.isLoaded)
        case ("POST", "/unload"):
            // Never clear the resident container under an in-flight request:
            // the generation would keep running orphaned on the GPU while
            // `/health` and `/v1/models` report the model as unloaded.
            if let busy = busyUnloadResponse(activeRequests: activeRequests) { return busy }
            let wasLoaded = await store.isLoaded
            await store.unload()
            return .json(
                .object([
                    "status": .string("ok"),
                    "unloaded": .bool(wasLoaded),
                    "loaded": .bool(false),
                ]))
        case ("POST", "/v1/responses"):
            return await handleResponses(request)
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
                chatInputModalities(
                    mode: configuration.mode, modelId: configuration.modelId)),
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

    private func handleResponses(_ request: HTTPRequest) async -> HTTPResponse {
        let payload: ResponsesRequestPayload
        do {
            payload = try ResponsesRequestPayload.parse(body: request.body)
        } catch {
            return .error("\(error)", status: 400)
        }
        if payload.stream {
            return .stream { writer in
                await self.handleStreamingResponse(payload, writer: writer)
            }
        }
        activeRequests += 1
        defer { activeRequests -= 1 }
        guard await gate.lock() else { return .error("Request cancelled", status: 499) }
        do {
            let result = try await self.runChat(payload) { _ in }
            await gate.unlock()
            return self.nonStreamingResponse(for: payload, result: result)
        } catch {
            await gate.unlock()
            return .error("Local MLX generation failed: \(error)", status: 500, type: "server_error")
        }
    }

    private func handleStreamingResponse(
        _ payload: ResponsesRequestPayload, writer: HTTPStreamWriter
    ) async {
        activeRequests += 1
        defer { activeRequests -= 1 }
        guard await gate.lock() else { return }
        let emitter = ResponseStreamEmitter(
            writer: writer,
            id: "resp_\(UUID().uuidString.replacingOccurrences(of: "-", with: ""))",
            createdAt: Int(Date().timeIntervalSince1970),
            modelName: payload.model ?? configuration.modelId)
        do {
            await emitter.start()
            let result = try await self.runChat(payload) { delta in
                await emitter.emit(delta)
            }
            await emitter.finish(result: result, scope: self)
        } catch {
            if !Task.isCancelled { await emitter.emitError(error) }
        }
        await gate.unlock()
    }

    private func runChat(
        _ payload: ResponsesRequestPayload,
        onDelta: @escaping @Sendable (ChatDelta) async -> Void
    ) async throws -> ChatResult {
        try Task.checkCancellation()
        let container = try await store.ensureLoaded()
        try Task.checkCancellation()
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
        try Task.checkCancellation()
        let parameters = makeGenerateParameters(payload)
        let stream = try await container.generate(
            input: lmInput, parameters: parameters, tools: toolSpecs)

        var result = ChatResult()
        var filter = StopSequenceFilter(sequences: payload.stop)
        var stopped = false
        for await event in stream {
            try Task.checkCancellation()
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
        // AsyncStream cancellation can end iteration without throwing.
        try Task.checkCancellation()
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
        for payload: ResponsesRequestPayload, result: ChatResult
    ) -> HTTPResponse {
        let modelName = payload.model ?? configuration.modelId
        var output: [JSONPayload] = []
        if !result.reasoning.isEmpty {
            output.append(
                .object([
                    "id": .string("rs_\(UUID().uuidString.replacingOccurrences(of: "-", with: ""))"),
                    "type": .string("reasoning"),
                    "status": .string("completed"),
                    "summary": .array([
                        .object([
                            "type": .string("summary_text"),
                            "text": .string(result.reasoning),
                        ])
                    ]),
                ]))
        }
        if !result.content.isEmpty || result.toolCalls.isEmpty {
            output.append(
                .object([
                    "id": .string("msg_\(UUID().uuidString.replacingOccurrences(of: "-", with: ""))"),
                    "type": .string("message"),
                    "status": .string("completed"),
                    "role": .string("assistant"),
                    "content": .array([
                        .object([
                            "type": .string("output_text"),
                            "text": .string(result.content),
                            "annotations": .array([]),
                        ])
                    ]),
                ]))
        }
        for (index, call) in result.toolCalls.enumerated() {
            let arguments = encodeJSONString(
                toolCallArgumentsPayload(call.function.arguments))
            output.append(
                .object([
                    "id": .string("fc_\(UUID().uuidString.replacingOccurrences(of: "-", with: ""))"),
                    "type": .string("function_call"),
                    "status": .string("completed"),
                    "call_id": .string(call.id ?? "call_\(index)"),
                    "name": .string(call.function.name),
                    "arguments": .string(arguments),
                ]))
        }
        let isIncomplete = result.finishReason == "length"
        let response = makeResponseObject(
            id: "resp_\(UUID().uuidString.replacingOccurrences(of: "-", with: ""))",
            createdAt: Int(Date().timeIntervalSince1970),
            modelName: modelName,
            status: isIncomplete ? "incomplete" : "completed",
            output: output,
            outputText: result.content,
            usage: usagePayload(result: result),
            incompleteReason: isIncomplete ? "max_output_tokens" : nil)
        return .json(response)
    }

    func usagePayload(result: ChatResult) -> JSONPayload {
        let inputTokens = result.info?.totalPromptTokenCount ?? 0
        let outputTokens = result.info?.generationTokenCount ?? 0
        return .object([
            "input_tokens": .int(inputTokens),
            "output_tokens": .int(outputTokens),
            "total_tokens": .int(inputTokens + outputTokens),
        ])
    }

    private func makeGenerateParameters(_ payload: ResponsesRequestPayload) -> GenerateParameters {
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
        _ payload: ResponsesRequestPayload, toolSpecs: [[String: any Sendable]]?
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
