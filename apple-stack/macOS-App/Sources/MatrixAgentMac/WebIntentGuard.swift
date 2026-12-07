import Foundation

/// Shared hardening for WebView-originated native intents.
///
/// Both conversation surfaces (main workbench and the floating launcher)
/// render the same WKWebView bundle and therefore receive the same
/// `openLink` / `fileAction` events. Routing them through one guard keeps
/// the security policy identical: an injected `openInEditor` must never be
/// able to launch arbitrary apps, shell scripts, or escape the workspace.
enum WebIntentGuard {
    /// Suffixes `NSWorkspace.open` would treat as *launchables* rather than
    /// documents.
    static let blockedFileExtensions: Set<String> = [
        "app", "bundle", "command", "pkg", "dmg", "jar", "exec",
        "sh", "zsh", "bash", "fish", "scpt", "scptd", "osa",
        "workflow", "action", "bat", "cmd", "term", "webloc"
    ]

    /// Only hand web-originated URLs to the system; anything the page
    /// produced must stay on http(s) so a crafted href can't invoke
    /// file:, applewebdata:, or custom app schemes.
    ///
    /// - Returns: the validated URL, or nil when the scheme is not http(s).
    static func browserSafeURL(_ url: URL) -> URL? {
        guard let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https" else {
            return nil
        }
        return url
    }

    /// Validate a WebView-originated path before touching `NSWorkspace`:
    /// - reject empty/traversal paths and known launchable suffixes;
    /// - resolve symlinks so a path can't smuggle outside its root;
    /// - once a workspace is chosen, require the file to live inside it;
    /// - `openInEditor` additionally requires a plain regular file
    ///   (no directories, no app packages).
    static func safeguardedFileURL(
        _ rawPath: String,
        workspaceRoot: String,
        forOpenInEditor requiresRegularFile: Bool
    ) -> URL? {
        let trimmed = rawPath.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !trimmed.contains("..") else { return nil }

        let url = URL(fileURLWithPath: trimmed).standardizedFileURL
        guard !blockedFileExtensions.contains(url.pathExtension.lowercased()) else { return nil }

        let resolved = url.resolvingSymlinksInPath()
        let path = resolved.path

        // Confine to the user-selected workspace when one is active.
        let workspace = workspaceRoot.trimmingCharacters(in: .whitespacesAndNewlines)
        if !workspace.isEmpty {
            let root = URL(fileURLWithPath: workspace).standardizedFileURL.resolvingSymlinksInPath().path
            guard path.hasPrefix(root + "/") else { return nil }
        }

        guard FileManager.default.fileExists(atPath: path) else { return nil }
        if requiresRegularFile {
            var isDirectory: ObjCBool = false
            guard FileManager.default.isReadableFile(atPath: path),
                  !FileManager.default.fileExists(atPath: path, isDirectory: &isDirectory) || !isDirectory.boolValue
            else { return nil }
        }
        return resolved
    }
}
