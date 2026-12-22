import Foundation

/// Serializes model execution inside one MLX service process.
actor AsyncGate {
    private var locked = false
    private var waiters: [(id: UUID, continuation: CheckedContinuation<Bool, Never>)] = []

    func lock() async -> Bool {
        guard !Task.isCancelled else { return false }
        if !locked {
            locked = true
            return true
        }
        let id = UUID()
        return await withTaskCancellationHandler {
            await withCheckedContinuation { continuation in
                waiters.append((id, continuation))
            }
        } onCancel: {
            Task { await self.cancelWaiter(id) }
        }
    }

    private func cancelWaiter(_ id: UUID) {
        guard let index = waiters.firstIndex(where: { $0.id == id }) else { return }
        waiters.remove(at: index).continuation.resume(returning: false)
    }

    func unlock() {
        if waiters.isEmpty {
            locked = false
        } else {
            let next = waiters.removeFirst()
            next.continuation.resume(returning: true)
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
