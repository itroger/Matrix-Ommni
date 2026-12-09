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
        "sh", "zsh", "bash", "fish", "scpt", "scptd", "osa", "applescript",
        "workflow", "action", "bat", "cmd", "term", "terminal",
        "webloc", "inetloc", "fileloc", "mobileconfig"
    ]

    /// Safe application-managed directories allowed even when no workspace is
    /// selected (e.g. generated images in Chat mode).
    private static var allowedSafeRoots: [String] {
        let imagesDir = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/Application Support/matrix-agent/images", isDirectory: true)
            .standardizedFileURL
            .resolvingSymlinksInPath()
            .path
        return [imagesDir]
    }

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
        // Resolve symlinks BEFORE checking launchable extensions so a benign-looking
        // symlink (e.g. `readme.txt` -> `evil.command`) cannot bypass the denylist.
        let resolved = url.resolvingSymlinksInPath()
        guard !blockedFileExtensions.contains(url.pathExtension.lowercased()),
              !blockedFileExtensions.contains(resolved.pathExtension.lowercased())
        else { return nil }

        let path = resolved.path

        // Confine to the active workspace or explicitly allowed safe directories
        // (e.g. generated images). Fail closed when no workspace is selected and
        // the target is outside those safe directories.
        var allowedRoots = allowedSafeRoots
        let workspace = workspaceRoot.trimmingCharacters(in: .whitespacesAndNewlines)
        if !workspace.isEmpty {
            let root = URL(fileURLWithPath: workspace)
                .standardizedFileURL
                .resolvingSymlinksInPath()
                .path
            allowedRoots.append(root)
        }
        let isConfined = allowedRoots.contains { root in
            guard !root.isEmpty, root != "/" else { return false }
            let prefix = root.hasSuffix("/") ? root : root + "/"
            return path.hasPrefix(prefix)
        }
        guard isConfined else { return nil }

        var isDirectory: ObjCBool = false
        guard FileManager.default.fileExists(atPath: path, isDirectory: &isDirectory) else { return nil }
        if requiresRegularFile {
            guard !isDirectory.boolValue, FileManager.default.isReadableFile(atPath: path) else {
                return nil
            }
        }
        return resolved
    }
}
