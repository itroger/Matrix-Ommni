import Foundation

public enum ServerMode: String, Sendable {
    case text
    case vlm
    case embeddings
}

public struct ServerConfiguration: Sendable {
    public var mode: ServerMode
    public var modelId: String
    public var host: String
    public var port: UInt16
    public var maxBodyBytes: Int
    public var allowedHosts: [String]
    public var defaultMaxTokens: Int
    public var maxLength: Int
    public var dimensions: Int?
    public var preload: Bool

    public init(
        mode: ServerMode, modelId: String, host: String = "127.0.0.1", port: UInt16,
        maxBodyBytes: Int = 64 * 1024 * 1024, allowedHosts: [String] = [],
        defaultMaxTokens: Int = 8192, maxLength: Int = 512, dimensions: Int? = nil,
        preload: Bool = true
    ) {
        self.mode = mode
        self.modelId = modelId
        self.host = host
        self.port = port
        self.maxBodyBytes = maxBodyBytes
        self.allowedHosts = allowedHosts
        self.defaultMaxTokens = defaultMaxTokens
        self.maxLength = maxLength
        self.dimensions = dimensions
        self.preload = preload
    }

    public static func parse(
        arguments: [String], environment: [String: String] = ProcessInfo.processInfo.environment
    ) throws -> ServerConfiguration {
        guard arguments.count >= 2, let mode = ServerMode(rawValue: arguments[1]) else {
            throw ConfigurationError.invalidArguments(
                "usage: mlx-swift-server <text|vlm|embeddings> [--model id] [--host 127.0.0.1] [--port N] ...")
        }
        var options: [String: String] = [:]
        var flags = Set<String>()
        var index = 2
        while index < arguments.count {
            let argument = arguments[index]
            guard argument.hasPrefix("--") else {
                throw ConfigurationError.invalidArguments("unexpected argument: \(argument)")
            }
            let key = String(argument.dropFirst(2))
            if index + 1 < arguments.count, !arguments[index + 1].hasPrefix("--") {
                options[key] = arguments[index + 1]
                index += 2
            } else {
                flags.insert(key)
                index += 1
            }
        }

        func env(_ key: String, _ fallback: String? = nil) -> String? {
            if let value = environment[key], !value.isEmpty { return value }
            return fallback
        }

        let defaultModel: String
        let defaultPort: UInt16
        let defaultHost: String
        let hostEnv: String
        let portEnv: String
        let modelEnv: String
        let maxTokensEnv: String
        let maxLengthEnv: String
        let dimensionsEnv: String
        let maxBodyEnv: String
        let allowedHostsEnv: String
        switch mode {
        case .text:
            defaultModel = "mlx-community/gemma-4-26b-a4b-it-4bit"
            defaultPort = 8080
            defaultHost = "127.0.0.1"
            hostEnv = "MLX_HOST"
            portEnv = "MLX_PORT"
            modelEnv = "MLX_DEFAULT_MODEL"
            maxTokensEnv = "MLX_MAX_TOKENS"
            maxLengthEnv = "MLX_MAX_LENGTH"
            dimensionsEnv = "MLX_DIMENSIONS"
            maxBodyEnv = "MLX_MAX_BODY_BYTES"
            allowedHostsEnv = "MLX_ALLOWED_HOSTS"
        case .vlm:
            defaultModel = "mlx-community/flux-3-image-klein-pup-4bit"
            defaultPort = 8083
            defaultHost = "127.0.0.1"
            hostEnv = "MLX_VLM_HOST"
            portEnv = "MLX_VLM_PORT"
            modelEnv = "MLX_VLM_MODEL"
            maxTokensEnv = "MLX_VLM_MAX_TOKENS"
            maxLengthEnv = "MLX_VLM_MAX_LENGTH"
            dimensionsEnv = "MLX_VLM_DIMENSIONS"
            maxBodyEnv = "MLX_VLM_MAX_BODY_BYTES"
            allowedHostsEnv = "MLX_VLM_ALLOWED_HOSTS"
        case .embeddings:
            defaultModel = "mlx-community/embeddinggemma-2-8bit"
            defaultPort = 8081
            defaultHost = "127.0.0.1"
            hostEnv = "MLX_EMBEDDING_HOST"
            portEnv = "MLX_EMBEDDING_PORT"
            modelEnv = "MLX_EMBEDDING_MODEL"
            maxTokensEnv = "MLX_EMBEDDING_MAX_TOKENS"
            maxLengthEnv = "MLX_EMBEDDING_MAX_LENGTH"
            dimensionsEnv = "MLX_EMBEDDING_DIMENSIONS"
            maxBodyEnv = "MLX_EMBEDDING_MAX_BODY_BYTES"
            allowedHostsEnv = "MLX_EMBEDDING_ALLOWED_HOSTS"
        }

        let model = options["model"] ?? env(modelEnv) ?? env("MLX_MODEL") ?? defaultModel
        let host = options["host"] ?? env(hostEnv) ?? defaultHost
        guard let port = UInt16(options["port"] ?? env(portEnv) ?? String(defaultPort)), port > 0 else {
            throw ConfigurationError.invalidArguments("invalid port")
        }
        let maxTokens = Int(options["max-tokens"] ?? env(maxTokensEnv) ?? "8192") ?? 8192
        let maxLength = Int(options["max-length"] ?? env(maxLengthEnv) ?? "512") ?? 512
        let rawDimensions: String?
        if mode == .embeddings {
            rawDimensions = options["dimensions"] ?? env(dimensionsEnv)
                ?? env("EMBEDDING_DIMENSIONS") ?? "2304"
        } else {
            rawDimensions = options["dimensions"] ?? env(dimensionsEnv)
        }
        let maxBodyBytes = Int(options["max-body-bytes"] ?? env(maxBodyEnv) ?? "67108864") ?? (64 * 1024 * 1024)
        let allowedHosts = (options["allowed-hosts"] ?? env(allowedHostsEnv) ?? "")
            .split(separator: ",")
            .map { $0.trimmingCharacters(in: .whitespaces).lowercased() }
            .filter { !$0.isEmpty }
        return ServerConfiguration(
            mode: mode,
            modelId: model,
            host: host,
            port: port,
            maxBodyBytes: maxBodyBytes,
            allowedHosts: allowedHosts,
            defaultMaxTokens: maxTokens,
            maxLength: maxLength,
            dimensions: rawDimensions.flatMap(Int.init),
            preload: flags.contains("no-preload") ? false : true)
    }
}

public enum ConfigurationError: Error, CustomStringConvertible {
    case invalidArguments(String)

    public var description: String {
        switch self {
        case .invalidArguments(let message): return message
        }
    }
}

public enum ModelDirectoryResolver {
    /// Resolves a Hugging Face repo id to an already-downloaded MLX snapshot in
    /// the shared Python/swift-transformers cache so switching to Swift never
    /// re-downloads existing weights. Explicit filesystem paths are used as-is.
    public static func resolveLocalDirectory(
        for modelId: String, environment: [String: String] = ProcessInfo.processInfo.environment,
        fileExists: (String) -> Bool = { FileManager.default.fileExists(atPath: $0) }
    ) -> URL? {
        let expanded = (modelId as NSString).expandingTildeInPath
        var isDirectory: ObjCBool = false
        if fileExists(expanded), FileManager.default.fileExists(atPath: expanded, isDirectory: &isDirectory) {
            if isDirectory.boolValue { return URL(fileURLWithPath: expanded) }
        }
        guard modelId.contains("/") else { return nil }

        var roots: [URL] = []
        if let hfHome = environment["HF_HOME"], !hfHome.isEmpty {
            roots.append(URL(fileURLWithPath: hfHome).appendingPathComponent("hub"))
        }
        if let hubCache = environment["HUGGINGFACE_HUB_CACHE"], !hubCache.isEmpty {
            roots.append(URL(fileURLWithPath: hubCache))
        }
        let home = URL(fileURLWithPath: NSHomeDirectory())
        roots.append(home.appendingPathComponent(".cache/huggingface/hub"))
        roots.append(home.appendingPathComponent("Library/Caches/huggingface/hub"))

        let folderName = "models--" + modelId.replacingOccurrences(of: "/", with: "--")
        for root in roots {
            let modelRoot = root.appendingPathComponent(folderName)
            guard fileExists(modelRoot.path) else { continue }
            let snapshots = modelRoot.appendingPathComponent("snapshots")
            let refFile = modelRoot.appendingPathComponent("refs/main")
            var candidates: [URL] = []
            if let revision = try? String(contentsOf: refFile, encoding: .utf8)
                .trimmingCharacters(in: .whitespacesAndNewlines), !revision.isEmpty
            {
                candidates.append(snapshots.appendingPathComponent(revision))
            }
            if let entries = try? FileManager.default.contentsOfDirectory(
                at: snapshots, includingPropertiesForKeys: nil)
            {
                candidates.append(contentsOf: entries.sorted { $0.lastPathComponent > $1.lastPathComponent })
            }
            for candidate in candidates where isSnapshotComplete(candidate, fileExists: fileExists) {
                return candidate
            }
        }
        return nil
    }

    private static func isSnapshotComplete(_ directory: URL, fileExists: (String) -> Bool) -> Bool {
        let config = directory.appendingPathComponent("config.json").path
        guard fileExists(config) else { return false }
        let index = directory.appendingPathComponent("model.safetensors.index.json")
        if fileExists(index.path) {
            guard let data = try? Data(contentsOf: index),
                let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                let weightMap = json["weight_map"] as? [String: String]
            else { return false }
            let files = Set(weightMap.values)
            if files.isEmpty { return false }
            return files.allSatisfy { fileExists(directory.appendingPathComponent($0).path) }
        }
        if let entries = try? FileManager.default.contentsOfDirectory(
            at: directory, includingPropertiesForKeys: nil)
        {
            return entries.contains { $0.pathExtension == "safetensors" }
        }
        return false
    }

    /// Reads a best-effort context window from the model's config.json.
    public static func contextWindow(from directory: URL?) -> Int? {
        guard let directory else { return nil }
        let url = directory.appendingPathComponent("config.json")
        guard let data = try? Data(contentsOf: url),
            let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
        else { return nil }
        if let nested = json["text_config"] as? [String: Any],
            let value = nested["max_position_embeddings"] as? Int
        {
            return value
        }
        return json["max_position_embeddings"] as? Int
    }
}
