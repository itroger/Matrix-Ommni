#if os(iOS)
import AgentCoreKit
import Foundation

/// UserDefaults-backed persistence for the user-configured backend
/// connection (Tailscale / LAN address + optional bearer token). The token
/// is a bearer credential for a private tailnet, not a user secret like a
/// password; Keychain is still the better home long-term, but UserDefaults
/// keeps this dependency-free and survives app restarts, which the
/// previous `@State`-only settings did not.
@MainActor
enum ServerConnectionSettings {
    private static let defaults = UserDefaults.standard
    private static let urlKey = "matrix.server.baseURL"
    private static let tokenKey = "matrix.server.authToken"

    static var savedConfiguration: OmniServerConfiguration? {
        get {
            guard let raw = defaults.string(forKey: urlKey) else { return nil }
            guard let url = URL(string: raw) else { return nil }
            let token = defaults.string(forKey: tokenKey)
            return OmniServerConfiguration(baseURL: url, authToken: token)
        }
        set {
            if let newValue {
                defaults.set(newValue.baseURL.absoluteString, forKey: urlKey)
                if let token = newValue.authToken, !token.isEmpty {
                    defaults.set(token, forKey: tokenKey)
                } else {
                    defaults.removeObject(forKey: tokenKey)
                }
            } else {
                defaults.removeObject(forKey: urlKey)
                defaults.removeObject(forKey: tokenKey)
            }
        }
    }

    /// Launch configuration: user-saved Tailscale/LAN settings win; fall
    /// back to loopback + the auto-discovered local Keychain token.
    static var launchConfiguration: OmniServerConfiguration {
        savedConfiguration ?? .localDefault
    }
}
#endif
