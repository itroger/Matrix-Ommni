import Foundation
import HuggingFace
import MLX
import MLXEmbedders
import MLXLMCommon
import MLXHuggingFace
import Tokenizers

enum EmbeddingRequestError: Error, CustomStringConvertible {
    case invalidRequest(String)

    var description: String {
        switch self {
        case .invalidRequest(let message): return message
        }
    }
}

struct EmbeddingRequestPayload: Sendable {
    var inputs: [String]
    var model: String?
    var dimensions: Int?

    static func parse(body: Data) throws -> EmbeddingRequestPayload {
        let root: JSONPayload
        do {
            root = try JSONDecoder().decode(JSONPayload.self, from: body)
        } catch {
            throw EmbeddingRequestError.invalidRequest("Request body is not valid JSON")
        }
        guard let object = root.objectValue else {
            throw EmbeddingRequestError.invalidRequest("Request body must be a JSON object")
        }
        guard let rawInput = object["input"] else {
            throw EmbeddingRequestError.invalidRequest("input is required")
        }
        let inputs: [String]
        if let single = rawInput.stringValue {
            inputs = [single]
        } else if let list = rawInput.arrayValue {
            inputs = try list.map { item in
                guard let text = item.stringValue else {
                    throw EmbeddingRequestError.invalidRequest("every input item must be a string")
                }
                return text
            }
        } else {
            throw EmbeddingRequestError.invalidRequest("input must be a string or an array of strings")
        }
        if inputs.count > 64 {
            throw EmbeddingRequestError.invalidRequest("too many inputs: \(inputs.count) > 64")
        }
        for text in inputs where text.count > 200_000 {
            throw EmbeddingRequestError.invalidRequest("input text exceeds 200000 characters")
        }
        let dimensions = object["dimensions"]?.intValue
        if let dimensions, dimensions <= 0 {
            throw EmbeddingRequestError.invalidRequest("dimensions must be a positive integer")
        }
        return EmbeddingRequestPayload(
            inputs: inputs, model: object["model"]?.stringValue, dimensions: dimensions)
    }
}

actor EmbeddingModelStore {
    let modelId: String
    let resolvedDirectory: URL?
    private var container: EmbedderModelContainer?
    private var loadTask: Task<EmbedderModelContainer, Error>?

    init(modelId: String, resolvedDirectory: URL?) {
        self.modelId = modelId
        self.resolvedDirectory = resolvedDirectory
    }

    var isLoaded: Bool { container != nil }

    func ensureLoaded() async throws -> EmbedderModelContainer {
        if let container { return container }
        if let loadTask { return try await loadTask.value }
        let modelId = self.modelId
        let directory = self.resolvedDirectory
        let task = Task.detached(priority: .userInitiated) {
            try await loadEmbeddingContainer(modelId: modelId, directory: directory)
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

func loadEmbeddingContainer(modelId: String, directory: URL?) async throws -> EmbedderModelContainer {
    let started = Date()
    let configuration: ModelConfiguration
    if let directory {
        configuration = ModelConfiguration(directory: directory)
    } else {
        configuration = EmbedderRegistry.shared.configuration(id: modelId)
    }
    logInfo("loading embedding model \(modelId) from \(directory?.path ?? "Hugging Face hub")...")
    let container = try await EmbedderModelFactory.shared.loadContainer(
        from: #hubDownloader(), using: #huggingFaceTokenizerLoader(),
        configuration: configuration)
    let elapsed = String(format: "%.1f", Date().timeIntervalSince(started))
    logInfo("loaded embedding model \(modelId) in \(elapsed)s")
    return container
}

public actor EmbeddingService {
    let configuration: ServerConfiguration
    let store: EmbeddingModelStore
    let gate = AsyncGate()

    public init(configuration: ServerConfiguration) {
        self.configuration = configuration
        let directory = ModelDirectoryResolver.resolveLocalDirectory(for: configuration.modelId)
        self.store = EmbeddingModelStore(modelId: configuration.modelId, resolvedDirectory: directory)
    }

    public func preloadIfRequested() async {
        guard configuration.preload else { return }
        Task.detached { [store] in
            do {
                _ = try await store.ensureLoaded()
            } catch {
                logInfo("embedding preload failed: \(error.localizedDescription)")
            }
        }
    }

    public func handle(_ request: HTTPRequest) async -> HTTPResponse {
        switch (request.method, request.path) {
        case ("GET", "/health"):
            return .json(
                .object([
                    "status": .string("ok"),
                    "model": .string(configuration.modelId),
                    "engine": .string("mlx-swift"),
                    "loaded": .bool(await store.isLoaded),
                ]))
        case ("GET", "/v1/models"):
            return .json(
                .object([
                    "object": .string("list"),
                    "data": .array([
                        .object([
                            "id": .string(configuration.modelId),
                            "object": .string("model"),
                            "owned_by": .string("mlx-swift"),
                            "loaded": .bool(await store.isLoaded),
                        ])
                    ]),
                ]))
        case ("POST", "/unload"):
            let wasLoaded = await store.isLoaded
            await store.unload()
            return .json(
                .object([
                    "status": .string("ok"),
                    "unloaded": .bool(wasLoaded),
                    "loaded": .bool(false),
                ]))
        case ("POST", "/v1/embeddings"):
            return await handleEmbeddings(request)
        case ("OPTIONS", _):
            return HTTPResponse(status: 204, headers: ["Allow": "GET, POST, OPTIONS"], body: .bytes(Data()))
        default:
            return .error("Not found: \(request.method) \(request.path)", status: 404, type: "not_found")
        }
    }

    private func handleEmbeddings(_ request: HTTPRequest) async -> HTTPResponse {
        let payload: EmbeddingRequestPayload
        do {
            payload = try EmbeddingRequestPayload.parse(body: request.body)
        } catch {
            return .error("\(error)", status: 400)
        }
        if payload.inputs.isEmpty {
            return .json(
                .object([
                    "object": .string("list"),
                    "data": .array([]),
                    "model": .string(configuration.modelId),
                    "usage": .object([
                        "prompt_tokens": .int(0), "total_tokens": .int(0),
                    ]),
                ]))
        }
        await gate.lock()
        do {
            let result = try await embed(payload)
            await gate.unlock()
            return result
        } catch let error as EmbeddingRequestError {
            await gate.unlock()
            return .error("\(error)", status: 400)
        } catch {
            await gate.unlock()
            return .error("Local MLX embedding failed: \(error)", status: 500, type: "server_error")
        }
    }

    private func embed(_ payload: EmbeddingRequestPayload) async throws -> HTTPResponse {
        let container = try await store.ensureLoaded()
        let maxLength = max(1, configuration.maxLength)
        var vectors: [[Float]] = []
        var tokenCount = 0

        for text in payload.inputs {
            let value = text.isEmpty ? " " : text
            let (vector, tokens) = await container.perform { context -> ([Float], Int) in
                var ids = context.tokenizer.encode(text: value, addSpecialTokens: true)
                if ids.count > maxLength {
                    ids = Array(ids.prefix(maxLength))
                }
                if ids.isEmpty { ids = [0] }
                let input = MLXArray(ids).expandedDimensions(axis: 0)
                let output = context.model(
                    input, positionIds: nil, tokenTypeIds: nil, attentionMask: nil)
                var pooled = context.pooling(output, normalize: true)
                pooled = pooled.reshaped(-1)
                pooled.eval()
                return (pooled.asArray(Float.self), ids.count)
            }
            var adjusted = vector
            if let target = configuration.dimensions {
                adjusted = fitDimensions(adjusted, target: target)
                adjusted = l2Normalize(adjusted)
            }
            if let requested = payload.dimensions {
                guard requested <= adjusted.count else {
                    throw EmbeddingRequestError.invalidRequest(
                        "dimensions must be between 1 and \(adjusted.count)")
                }
                if requested < adjusted.count {
                    adjusted = Array(adjusted.prefix(requested))
                    adjusted = l2Normalize(adjusted)
                }
            }
            vectors.append(adjusted)
            tokenCount += tokens
        }

        let modelName = payload.model ?? configuration.modelId
        return .json(
            .object([
                "object": .string("list"),
                "data": .array(
                    vectors.enumerated().map { index, vector in
                        .object([
                            "object": .string("embedding"),
                            "index": .int(index),
                            "embedding": .array(vector.map { .double(Double($0)) }),
                        ])
                    }),
                "model": .string(modelName),
                "usage": .object([
                    "prompt_tokens": .int(tokenCount),
                    "total_tokens": .int(tokenCount),
                ]),
            ]))
    }

    private func fitDimensions(_ vector: [Float], target: Int) -> [Float] {
        if vector.count == target { return vector }
        if vector.count > target { return Array(vector.prefix(target)) }
        return vector + [Float](repeating: 0, count: target - vector.count)
    }

    private func l2Normalize(_ vector: [Float]) -> [Float] {
        var sum: Float = 0
        for value in vector { sum += value * value }
        guard sum > 0 else { return vector }
        let inverse = 1 / sqrt(sum)
        return vector.map { $0 * inverse }
    }
}
