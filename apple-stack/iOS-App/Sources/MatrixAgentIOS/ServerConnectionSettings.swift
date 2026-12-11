#if os(iOS)
import AgentCoreKit
import Foundation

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

    // MARK: - Keychain storage (shared AgentCoreKit wrapper)

    private static func readTokenFromKeychain() -> String? {
        KeychainStore.read(service: keychainService, account: keychainAccount)
    }

    private static func saveTokenToKeychain(_ token: String) {
        KeychainStore.save(token, service: keychainService, account: keychainAccount)
    }

    private static func deleteTokenFromKeychain() {
        KeychainStore.delete(service: keychainService, account: keychainAccount)
    }
}
#endif
