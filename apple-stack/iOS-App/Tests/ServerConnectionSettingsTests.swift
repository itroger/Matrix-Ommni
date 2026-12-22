// Run from iOS-App with swiftc Sources/MatrixAgentIOS/ServerConnectionSettings.swift Tests/ServerConnectionSettingsTests.swift -o /tmp/matrix-settings-tests && /tmp/matrix-settings-tests
import Foundation

@main
struct ServerConnectionSettingsTests {
    @MainActor
    static func main() {
        let suite = "matrix.tests.\(UUID().uuidString)"
        let storage = UserDefaults(suiteName: suite)!
        defer { storage.removePersistentDomain(forName: suite) }
        let key = "matrix.server.baseURL"
        typealias Settings = ServerConnectionSettings
        for (original, expected) in [
            ("http://100.64.12.7:3000", "http://100.64.12.7:8080"),
            ("https://[::1]:3000/a%2Fb?q=3000#x", "https://[::1]:8080/a%2Fb?q=3000#x"),
            ("https://mac.tailnet:9443", "https://mac.tailnet:9443"),
            ("https://mac.tailnet/path:3000", "https://mac.tailnet/path:3000"),
            ("http://localhost:8080", "http://localhost:8080"),
        ] {
            storage.removePersistentDomain(forName: suite)
            storage.set(original, forKey: key)
            precondition(Settings.savedURL(in: storage)?.absoluteString == expected)
            precondition(storage.string(forKey: key) == expected)
            precondition(Settings.savedURL(in: storage)?.absoluteString == expected)
        }
        Settings.saveURL(nil, in: storage)
        precondition(Settings.savedURL(in: storage) == nil)
        storage.removePersistentDomain(forName: suite)
        let custom = URL(string: "http://custom.local:3000")!
        Settings.saveURL(custom, in: storage)
        precondition(Settings.savedURL(in: storage) == custom)
        print("Server connection migration passed")
    }
}
