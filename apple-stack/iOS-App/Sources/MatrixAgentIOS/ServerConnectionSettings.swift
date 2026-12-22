import Foundation
#if os(iOS)
import AgentCoreKit
#endif

/// Persistence for the user-configured backend connection (Tailscale / LAN
/// address in UserDefaults; bearer token stored in the iOS Keychain with
/// `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`).
@MainActor
enum ServerConnectionSettings {
    private static let defaults = UserDefaults.standard
    private static let urlKey = "matrix.server.baseURL"
    private static let migratedKey = "matrix.server.migratedPort8080"

    // Only migrate pre-upgrade settings. A later explicit choice of 3000 must stick.
    static func savedURL(in storage: UserDefaults) -> URL? {
        guard let raw = storage.string(forKey: urlKey) else { return nil }
        guard !storage.bool(forKey: migratedKey) else { return URL(string: raw) }
        if var parts = URLComponents(string: raw),
           let scheme = parts.scheme?.lowercased(), ["http", "https"].contains(scheme),
           parts.host?.isEmpty == false, parts.port == 3000 {
            parts.port = 8080
            guard let url = parts.url else { return URL(string: raw) }
            saveURL(url, in: storage)
            return url
        }
        storage.set(true, forKey: migratedKey)
        return URL(string: raw)
    }

    static func saveURL(_ url: URL?, in storage: UserDefaults) {
        storage.set(url?.absoluteString, forKey: urlKey)
        storage.set(true, forKey: migratedKey)
    }

    #if os(iOS)
    private static let keychainService = "com.matrix-agent.ios.server"
    private static let keychainAccount = "authToken"

    static var savedConfiguration: OmniServerConfiguration? {
        get {
            guard let url = savedURL(in: defaults) else { return nil }
            let token = readTokenFromKeychain()
            return OmniServerConfiguration(baseURL: url, authToken: token)
        }
        set {
            saveURL(newValue?.baseURL, in: defaults)
            if let token = newValue?.authToken, !token.isEmpty {
                saveTokenToKeychain(token)
            } else {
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
    #endif
}
