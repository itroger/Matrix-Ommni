import Foundation

public enum MLXSwiftServerApp {
    public static func run(
        arguments: [String], environment: [String: String] = ProcessInfo.processInfo.environment
    ) async throws {
        let configuration = try ServerConfiguration.parse(arguments: arguments, environment: environment)
        switch configuration.mode {
        case .text, .vlm:
            let service = ChatService(configuration: configuration)
            await service.preloadIfRequested()
            let server = try HTTPServer(
                host: configuration.host, port: configuration.port,
                allowedHosts: configuration.allowedHosts,
                maxBodyBytes: configuration.maxBodyBytes
            ) { request in
                await service.handle(request)
            }
            try await server.run()
        case .embeddings:
            let service = EmbeddingService(configuration: configuration)
            await service.preloadIfRequested()
            let server = try HTTPServer(
                host: configuration.host, port: configuration.port,
                allowedHosts: configuration.allowedHosts,
                maxBodyBytes: configuration.maxBodyBytes
            ) { request in
                await service.handle(request)
            }
            try await server.run()
        }
    }
}
