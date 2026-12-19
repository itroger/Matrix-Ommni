import Foundation

/// Serializes model execution inside one MLX service process.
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

/// Returns a conflict response when `/unload` arrives while a request is in
/// flight, so weights are never cleared under an active generation.
func busyUnloadResponse(activeRequests: Int) -> HTTPResponse? {
    guard activeRequests > 0 else { return nil }
    return .error(
        "Local MLX model is busy; refusing to unload during an active request",
        status: 409, type: "busy")
}

/// Lazily loads one MLX model container and deduplicates concurrent load
/// requests. Shared by the chat/VLM and embedding services.
actor ModelContainerStore<Container> {
    private let loader: @Sendable () async throws -> Container
    private var container: Container?
    private var loadTask: Task<Container, Error>?

    init(loader: @escaping @Sendable () async throws -> Container) {
        self.loader = loader
    }

    var isLoaded: Bool { container != nil }

    func ensureLoaded() async throws -> Container {
        if let container { return container }
        if let loadTask { return try await loadTask.value }
        let loader = self.loader
        let task = Task.detached(priority: .userInitiated) {
            try await loader()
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

/// Background preload shared by the MLX service entry points.
func preloadModelIfRequested(
    _ configuration: ServerConfiguration,
    label: String,
    load: @escaping @Sendable () async throws -> Void
) {
    guard configuration.preload else { return }
    Task.detached(priority: .userInitiated) {
        do {
            try await load()
        } catch {
            logInfo("\(label) failed: \(error.localizedDescription)")
        }
    }
}
