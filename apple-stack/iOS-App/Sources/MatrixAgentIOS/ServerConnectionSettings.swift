#if os(iOS)
import AgentCoreKit
import Foundation
import Security

/// Persistence for the user-configured backend connection (Tailscale / LAN
/// address in UserDefaults; bearer token stored in the iOS Keychain with
/// `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`).
@MainActor
enum ServerConnectionSettings {
    private static let defaults = UserDefaults.standard
    private static let urlKey = "matrix.server.baseURL"
    private static let keychainService = "com.matrix-agent.ios.server"
    private static let keychainAccount = "authToken"

    static var savedConfiguration: OmniServerConfiguration? {
        get {
            guard let raw = defaults.string(forKey: urlKey) else { return nil }
            guard let url = URL(string: raw) else { return nil }
            let token = readTokenFromKeychain()
            return OmniServerConfiguration(baseURL: url, authToken: token)
        }
        set {
            if let newValue {
                defaults.set(newValue.baseURL.absoluteString, forKey: urlKey)
                if let token = newValue.authToken, !token.isEmpty {
                    saveTokenToKeychain(token)
                } else {
                    deleteTokenFromKeychain()
                }
            } else {
                defaults.removeObject(forKey: urlKey)
                deleteTokenFromKeychain()
            }
        }
    }

    /// Launch configuration: user-saved Tailscale/LAN settings win; fall
    /// back to loopback + the auto-discovered local Keychain token.
    static var launchConfiguration: OmniServerConfiguration {
        savedConfiguration ?? .localDefault
    }

    // MARK: - Keychain storage

    private static var baseKeychainQuery: [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: keychainService,
            kSecAttrAccount as String: keychainAccount,
        ]
    }

    private static func readTokenFromKeychain() -> String? {
        var query = baseKeychainQuery
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne

        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        guard status == errSecSuccess,
              let data = item as? Data,
              let token = String(data: data, encoding: .utf8),
              !token.isEmpty else {
            return nil
        }
        return token
    }

    private static func saveTokenToKeychain(_ token: String) {
        let data = Data(token.utf8)
        let updateAttributes: [String: Any] = [
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]
        let status = SecItemUpdate(
            baseKeychainQuery as CFDictionary,
            updateAttributes as CFDictionary
        )
        if status == errSecItemNotFound {
            var addQuery = baseKeychainQuery
            addQuery[kSecValueData as String] = data
            addQuery[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
            SecItemAdd(addQuery as CFDictionary, nil)
        }
    }

    private static func deleteTokenFromKeychain() {
        SecItemDelete(baseKeychainQuery as CFDictionary)
    }
}
#endif
