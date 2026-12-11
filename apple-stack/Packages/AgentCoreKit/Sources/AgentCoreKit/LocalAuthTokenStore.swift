import Foundation

/// Single source of truth for how native apps discover the agent-server's
/// local bearer token. The token lives in the macOS Keychain as a
/// generic-password item.
///
/// Keep the service/account values in sync with
/// `ts-stack/packages/shared-types/src/local-auth.ts`.
public enum LocalAuthTokenStore {
    public static let keychainService = "com.matrix-agent.server"
    public static let keychainAccount = "local-api-token"

    /// Reads the token persisted by the agent-server.
    public static func read() -> String? {
        KeychainStore.read(service: keychainService, account: keychainAccount)
    }
}
