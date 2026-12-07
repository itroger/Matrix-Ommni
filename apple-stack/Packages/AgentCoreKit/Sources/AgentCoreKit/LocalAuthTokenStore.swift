import Foundation
import Security

/// Single source of truth for how native apps discover the agent-server's
/// local bearer token. The token lives in the macOS Keychain as a
/// generic-password item; the legacy `~/Library/Logs/matrix-agent/auth-token`
/// file is read only as a fallback during the migration window (the
/// agent-server imports and removes it on first start).
///
/// Keep the service/account values in sync with
/// `ts-stack/packages/shared-types/src/local-auth.ts`.
public enum LocalAuthTokenStore {
    public static let keychainService = "com.matrix-agent.server"
    public static let keychainAccount = "local-api-token"

    /// Keychain first, then the legacy log-directory file.
    public static func read() -> String? {
        if let token = readFromKeychain(), !token.isEmpty {
            return token
        }
        return readLegacyFile()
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

    static func readLegacyFile() -> String? {
        // The legacy log-file fallback only exists on macOS (the agent-server
        // imports and removes it there). iOS has no access to the macOS home
        // directory — and `homeDirectoryForCurrentUser` is not available on
        // iOS — so the Keychain path above is the only source.
        #if os(macOS)
        let url = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/Logs/matrix-agent/auth-token")
        guard let raw = try? String(contentsOf: url, encoding: .utf8) else {
            return nil
        }
        let token = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        return token.isEmpty ? nil : token
        #else
        return nil
        #endif
    }
}
