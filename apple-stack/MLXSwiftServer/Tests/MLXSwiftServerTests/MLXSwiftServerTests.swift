import Foundation
import Testing
@testable import MLXSwiftServerCore

@Test func parsesServerConfigurationFromArgumentsAndEnvironment() throws {
    let config = try ServerConfiguration.parse(
        arguments: ["mlx-swift-server", "text", "--model", "org/model", "--port", "18080", "--no-preload"],
        environment: [:])
    #expect(config.mode == .text)
    #expect(config.modelId == "org/model")
    #expect(config.port == 18080)
    #expect(config.preload == false)
    #expect(config.host == "127.0.0.1")

    let envConfig = try ServerConfiguration.parse(
        arguments: ["mlx-swift-server", "embeddings"],
        environment: [
            "MLX_EMBEDDING_MODEL": "mlx-community/embeddinggemma-2-8bit",
            "MLX_EMBEDDING_PORT": "18081",
            "MLX_EMBEDDING_DIMENSIONS": "2304",
            "MLX_EMBEDDING_MAX_LENGTH": "256",
        ])
    #expect(envConfig.mode == .embeddings)
    #expect(envConfig.port == 18081)
    #expect(envConfig.dimensions == 2304)
    #expect(envConfig.maxLength == 256)
}

@Test func parsesHTTPHeadersAndContentLengthBody() throws {
    let raw = "POST /v1/chat/completions HTTP/1.1\r\nHost: 127.0.0.1:8080\r\nContent-Type: application/json\r\nContent-Length: 11\r\n\r\n{\"x\":true}\n"
    let data = Data(raw.utf8)
    let head = try #require(try HTTPParser.parseHead(data))
    #expect(head.method == "POST")
    #expect(head.target == "/v1/chat/completions")
    #expect(head.headers["host"] == "127.0.0.1:8080")
    let body = try #require(try HTTPParser.extractBody(from: data, head: head, maxBodyBytes: 1024))
    #expect(String(data: body, encoding: .utf8) == "{\"x\":true}\n")
}

@Test func incompleteHTTPBodyReturnsNil() throws {
    let raw = "POST /v1/chat/completions HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 10\r\n\r\nshort"
    let data = Data(raw.utf8)
    let head = try #require(try HTTPParser.parseHead(data))
    #expect(try HTTPParser.extractBody(from: data, head: head, maxBodyBytes: 1024) == nil)
}

@Test func decodesChunkedHTTPBody() throws {
    let raw = "POST /v1/embeddings HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n6\r\n world\r\n0\r\n\r\n"
    let data = Data(raw.utf8)
    let head = try #require(try HTTPParser.parseHead(data))
    let body = try #require(try HTTPParser.extractBody(from: data, head: head, maxBodyBytes: 1024))
    #expect(String(data: body, encoding: .utf8) == "hello world")
}

@Test func resolvesLocalHuggingFaceSnapshotWithoutRedownload() throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("mlx-resolver-\(UUID().uuidString)")
    let hub = root.appendingPathComponent("hub")
    let snapshot = hub.appendingPathComponent("models--org--model/snapshots/abc123")
    try FileManager.default.createDirectory(at: snapshot, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: root) }
    try Data("{}".utf8).write(to: snapshot.appendingPathComponent("config.json"))
    try Data("weights".utf8).write(to: snapshot.appendingPathComponent("model.safetensors"))
    let resolved = ModelDirectoryResolver.resolveLocalDirectory(
        for: "org/model",
        environment: ["HF_HOME": root.path],
        fileExists: { FileManager.default.fileExists(atPath: $0) })
    #expect(resolved?.standardizedFileURL.path == snapshot.standardizedFileURL.path)
}

@Test func stopSequenceFilterWithholdsStopSuffix() {
    var filter = StopSequenceFilter(sequences: ["STOP", "\nUser:"])
    var emitted = filter.process("hello ST")
    #expect(filter.didStop == false)
    #expect(!emitted.contains("ST"))
    emitted += filter.process("OP more")
    #expect(filter.didStop == true)
    #expect(emitted == "hello ")
    #expect(filter.finish() == "")
}

@Test func parsesOpenAIChatRequestWithImagesAndTools() throws {
    let body = """
    {
      "model": "mlx-community/gemma-4-12B-it-8bit",
      "stream": true,
      "stream_options": {"include_usage": true},
      "max_tokens": 128,
      "temperature": 0.2,
      "messages": [
        {"role": "system", "content": "You are helpful."},
        {"role": "user", "content": [
          {"type": "text", "text": "Look"},
          {"type": "image_url", "image_url": {"url": "data:image/png;base64,AAAA"}}
        ]}
      ],
      "tools": [
        {"type": "function", "function": {"name": "calc", "parameters": {"type": "object"}}}
      ]
    }
    """
    let payload = try ChatCompletionRequestPayload.parse(body: Data(body.utf8))
    #expect(payload.stream == true)
    #expect(payload.includeUsage == true)
    #expect(payload.maxTokens == 128)
    #expect(abs((payload.temperature ?? 0) - 0.2) < 0.0001)
    #expect(payload.messages.count == 2)
    #expect(payload.messages[1].text == "Look")
    #expect(payload.messages[1].images == ["data:image/png;base64,AAAA"])
    #expect(payload.tools.count == 1)
}

@Test func parsesEmbeddingRequest() throws {
    let payload = try EmbeddingRequestPayload.parse(
        body: Data("{\"input\":[\"a\",\"b\"],\"dimensions\":128}".utf8))
    #expect(payload.inputs == ["a", "b"])
    #expect(payload.dimensions == 128)
}

private actor LoadCounter {
    private var count = 0

    func increment() -> Int {
        count += 1
        return count
    }

    var value: Int { count }
}

@Test func modelContainerStoreDeduplicatesConcurrentLoadsAndUnloads() async throws {
    let counter = LoadCounter()
    let store = ModelContainerStore<Int> {
        _ = await counter.increment()
        try await Task.sleep(nanoseconds: 20_000_000)
        return 7
    }

    async let first = store.ensureLoaded()
    async let second = store.ensureLoaded()
    let values = try await [first, second]
    #expect(values == [7, 7])
    let loadCount = await counter.value
    #expect(loadCount == 1)
    let loaded = await store.isLoaded
    #expect(loaded == true)

    await store.unload()
    let loadedAfterUnload = await store.isLoaded
    #expect(loadedAfterUnload == false)
}
