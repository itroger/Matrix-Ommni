import Foundation
import Security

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
        guard let token = readFromKeychain(), !token.isEmpty else {
            return nil
        }
        return token
    }

    static func readFromKeychain() -> String? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: keychainService,
            kSecAttrAccount as String: keychainAccount,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        guard status == errSecSuccess, let data = item as? Data else {
            return nil
        }
        return String(data: data, encoding: .utf8)?
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }
}
