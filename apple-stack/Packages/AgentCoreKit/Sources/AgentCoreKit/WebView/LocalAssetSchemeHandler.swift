import Foundation
import WebKit

/// Offline asset host for the single-instance WKWebView.
///
/// Serves the WKWebView render bundle (Vite + React SPA built from
/// `ts-stack/apps/webview`: HTML / JS / CSS / Wasm / fonts) from the App
/// Bundle under the custom `app://local/` scheme. Using a custom scheme —
/// instead of `loadFileURL` — avoids `file://` CORS restrictions that break
/// ES Module imports, Wasm instantiation and web fonts.
public final class LocalAssetSchemeHandler: NSObject, WKURLSchemeHandler, @unchecked Sendable {

    /// Root subdirectory inside the bundle resources, e.g. `"WebAssets"`.
    private let rootSubdirectory: String
    private let bundle: Bundle
    private let allowedOrigin: String

    /// Guards the started/finished task set: WKWebView may cancel a task
    /// concurrently with our IO completion, and touching a cancelled task
    /// throws an Objective-C exception. All membership checks and callbacks
    /// funnel through this lock.
    private let lock = NSLock()
    private var activeTasks: Set<ObjectIdentifier> = []

    public init(
        bundle: Bundle = .main,
        rootSubdirectory: String = "WebAssets",
        allowedOrigin: String = "app://local"
    ) {
        self.bundle = bundle
        self.rootSubdirectory = rootSubdirectory
        self.allowedOrigin = allowedOrigin
        super.init()
    }

    /// Bundles probed for the render bundle, in order:
    /// 1. The injected bundle (`.main` → `<App>.app/Contents/Resources` when
    ///    packaged, which is the production path).
    /// 2. SPM sibling resource bundles (`<Target>_<Target>.bundle`) next to
    ///    the executable, which is where SwiftPM stages `.copy` resources for
    ///    `swift run` development builds.
    private var candidateBundles: [Bundle] {
        var bundles = [bundle]
        if let execURL = Bundle.main.executableURL {
            let parent = execURL.deletingLastPathComponent()
            let contents = (try? FileManager.default.contentsOfDirectory(atPath: parent.path)) ?? []
            for entry in contents where entry.hasSuffix(".bundle") {
                if let b = Bundle(url: parent.appendingPathComponent(entry)) {
                    bundles.append(b)
                }
            }
        }
        return bundles
    }

    // MARK: - WKURLSchemeHandler

    public func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
        // WKURLSchemeHandler callbacks arrive on a private queue; do the
        // (fast, bundle-backed) IO right here and complete synchronously to
        // keep ordering guarantees, while guarding cancellation races.
        lock.lock()
        activeTasks.insert(ObjectIdentifier(task))
        lock.unlock()

        let url = task.request.url ?? URL(string: "app://local/index.html")!

        // Resolve `app://local/<path>` → `<bundle>/WebAssets/<path>`.
        // Empty path (the bare origin) maps to index.html so the SPA router
        // can request "/" naturally.
        var subpath = url.path.isEmpty || url.path == "/" ? "index.html" : url.path
        subpath.removeFirstIfSlash()

        // Reject path traversal (`..`, `.`, backslashes, NUL bytes) before
        // touching the bundle filesystem.
        let pathSegments = subpath.split(separator: "/", omittingEmptySubsequences: false)
        let hasInvalidSegment = url.pathComponents.contains("..")
            || subpath.contains("\\")
            || subpath.contains("\0")
            || pathSegments.contains(where: { $0 == ".." || $0 == "." || $0.isEmpty })
        if hasInvalidSegment {
            respondOrFail(task, url: url, statusCode: 403, headers: ["Content-Type": "text/plain"], body: Data("Forbidden".utf8))
            return
        }

        // Probe the production bundle first, then SPM staging bundles.
        // Resolution happens BEFORE any response is constructed: the status
        // code must reflect whether the resource actually exists, and a
        // failing read must surface as didFailWithError without WebKit ever
        // having seen a 200 for this task.
        var fileURL: URL?
        for candidate in candidateBundles {
            guard let candidateFile = candidate.url(
                forResource: (subpath as NSString).deletingPathExtension,
                withExtension: (subpath as NSString).pathExtension,
                subdirectory: rootSubdirectory
            ) else {
                continue
            }
            // Verify canonical containment inside `rootSubdirectory` so even a
            // symlink cannot escape the asset root.
            if let rootURL = candidate.resourceURL?.appendingPathComponent(rootSubdirectory, isDirectory: true) {
                let resolvedRoot = rootURL.standardizedFileURL.resolvingSymlinksInPath().path
                let resolvedFile = candidateFile.standardizedFileURL.resolvingSymlinksInPath().path
                let rootPrefix = resolvedRoot.hasSuffix("/") ? resolvedRoot : resolvedRoot + "/"
                guard resolvedFile.hasPrefix(rootPrefix) else { continue }
            }
            fileURL = candidateFile
            break
        }

        guard let fileURL else {
            // Dev ergonomics: log what the web layer asked for, then 404.
            #if DEBUG
            print("[LocalAssetSchemeHandler] 404 \(subpath)")
            #endif
            respondOrFail(task, url: url, statusCode: 404, headers: ["Content-Type": "text/plain"], body: Data("Not found: \(subpath)".utf8))
            return
        }

        do {
            let data = try Data(contentsOf: fileURL, options: .mappedIfSafe)
            respondOrFail(
                task, url: url, statusCode: 200,
                headers: [
                    "Content-Type": Self.mime(for: url),
                    "Cache-Control": "no-store",
                    "Access-Control-Allow-Origin": allowedOrigin,
                ],
                body: data
            )
        } catch {
            // Terminal failure. Report via didFailWithError ONLY — calling
            // didFinish() afterwards (or on a task WebKit already stopped)
            // throws an uncatchable NSInternalInconsistencyException and
            // crashes the process.
            failTask(task, error)
        }
    }

    public func webView(_ webView: WKWebView, stop urlSchemeTask: WKURLSchemeTask) {
        // The WebContent process cancelled the load (navigation, back-forward,
        // process swap). Mark it dead so pending callbacks become no-ops.
        let id = ObjectIdentifier(urlSchemeTask)
        lock.lock()
        activeTasks.remove(id)
        lock.unlock()
    }

    // MARK: - Internals

    /// Builds the HTTP response and completes the task with `body`.
    ///
    /// `HTTPURLResponse(url:statusCode:httpVersion:headerFields:)` returns
    /// nil when the URL contains characters that are illegal in an HTTP
    /// request line (non-ASCII, control chars, spaces in the wrong place…).
    /// Force-unwrapping that result crashed the whole app on such requests;
    /// here a nil response is reported as a terminal task failure instead.
    private func respondOrFail(
        _ task: WKURLSchemeTask,
        url: URL,
        statusCode: Int,
        headers: [String: String],
        body: Data
    ) {
        // Percent-encode any characters HTTP forbids so the response can be
        // constructed for asset paths containing spaces / non-ASCII names.
        let safeURL: URL = {
            if var comps = URLComponents(url: url, resolvingAgainstBaseURL: false) {
                comps.path = comps.path.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? comps.path
                if let rebuilt = comps.url { return rebuilt }
            }
            return url
        }()
        let response = HTTPURLResponse(
            url: safeURL, statusCode: statusCode,
            httpVersion: "HTTP/1.1", headerFields: headers
        )
        performWhileActive(task) {
            if let response {
                task.didReceive(response)
                task.didReceive(body)
                task.didFinish()
            } else {
                task.didFailWithError(
                    NSError(domain: "LocalAssetSchemeHandler", code: statusCode,
                            userInfo: [NSLocalizedDescriptionKey: "Could not build response for \(url)"])
                )
            }
        }
    }

    /// Runs `body` while holding the state lock, only if `task` is still
    /// active, and removes the task beforehand so the sequence is terminal.
    ///
    /// Performing the `did*` callbacks INSIDE the lock closes the race
    /// where `webView(_:stop:)` cancels the task between the membership
    /// check and the callback: `stop` blocks on the same lock until the
    /// terminal sequence has fully completed. Calling `did*` on a task
    /// WebKit already cancelled throws an uncatchable Objective-C
    /// exception, so membership and callback must be one critical section.
    private func performWhileActive(
        _ task: WKURLSchemeTask,
        _ body: () -> Void
    ) {
        lock.lock()
        defer { lock.unlock() }
        guard activeTasks.remove(ObjectIdentifier(task)) != nil else { return }
        body()
    }

    /// Terminal failure path: `didFailWithError` only, never followed by
    /// `didFinish` — WebKit treats that as a state-machine violation and
    /// throws NSInternalInconsistencyException.
    private func failTask(_ task: WKURLSchemeTask, _ error: Error) {
        lock.lock()
        defer { lock.unlock() }
        guard activeTasks.remove(ObjectIdentifier(task)) != nil else { return }
        task.didFailWithError(error)
    }

    /// Common MIME types for the Vite render bundle plus Shiki/KaTeX assets.
    nonisolated static func mime(for url: URL) -> String {
        switch url.pathExtension.lowercased() {
        case "html", "htm":            return "text/html; charset=utf-8"
        case "js", "mjs":              return "text/javascript; charset=utf-8"
        case "css":                    return "text/css; charset=utf-8"
        case "json", "map":            return "application/json; charset=utf-8"
        case "wasm":                   return "application/wasm"
        case "svg":                    return "image/svg+xml"
        case "png":                    return "image/png"
        case "jpg", "jpeg":            return "image/jpeg"
        case "gif":                    return "image/gif"
        case "webp":                   return "image/webp"
        case "ico":                    return "image/x-icon"
        case "ttf":                    return "font/ttf"
        case "otf":                    return "font/otf"
        case "woff":                   return "font/woff"
        case "woff2":                  return "font/woff2"
        case "txt", "md":              return "text/plain; charset=utf-8"
        case "xml":                    return "application/xml; charset=utf-8"
        case "mp4":                    return "video/mp4"
        case "webm":                   return "video/webm"
        case "mp3", "wav":             return "audio/mpeg"
        default:                       return "application/octet-stream"
        }
    }
}

private extension String {
    mutating func removeFirstIfSlash() {
        if hasPrefix("/") { removeFirst() }
    }
}
