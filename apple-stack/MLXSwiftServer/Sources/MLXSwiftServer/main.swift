import Foundation
import MLXSwiftServerCore

do {
    try await MLXSwiftServerApp.run(arguments: CommandLine.arguments)
} catch {
    logInfo("fatal: \(error)")
    exit(1)
}
