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

    /// Guards the started/finished task set: WKWebView may cancel a task
    /// concurrently with our IO completion, and touching a cancelled task
    /// throws an Objective-C exception. All membership checks and callbacks
    /// funnel through this lock.
    private let lock = NSLock()
    private var activeTasks: Set<ObjectIdentifier> = []

    public init(bundle: Bundle = .main, rootSubdirectory: String = "WebAssets") {
        self.bundle = bundle
        self.rootSubdirectory = rootSubdirectory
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

        let request = task.request
        let url = request.url ?? URL(string: "app://local/index.html")!

        let response = HTTPURLResponse(
            url: url,
            statusCode: 200,
            httpVersion: "HTTP/1.1",
            headerFields: [
                "Content-Type": Self.mime(for: url),
                "Cache-Control": "no-store",
                "Access-Control-Allow-Origin": "*",   // ES module / fetch friendliness
            ]
        )!

        guard isTaskActive(task) else { return }
        task.didReceive(response)

        // Resolve `app://local/<path>` → `<bundle>/WebAssets/<path>`.
        // Empty path (the bare origin) maps to index.html so the SPA router
        // can request "/" naturally.
        var subpath = url.path.isEmpty ? "index.html" : url.path
        subpath.removeFirstIfSlash()

        // Probe the production bundle first, then SPM staging bundles.
        var fileURL: URL?
        for candidate in candidateBundles {
            fileURL = candidate.url(
                forResource: (subpath as NSString).deletingPathExtension,
                withExtension: (subpath as NSString).pathExtension,
                subdirectory: rootSubdirectory
            )
            if fileURL != nil { break }
        }

        guard let fileURL else {
            // Dev ergonomics: log what the web layer asked for, then 404.
            #if DEBUG
            print("[LocalAssetSchemeHandler] 404 \(subpath)")
            #endif
            let notFound = HTTPURLResponse(
                url: url, statusCode: 404, httpVersion: "HTTP/1.1",
                headerFields: ["Content-Type": "text/plain"]
            )!
            guard isTaskActive(task) else { return }
            task.didReceive(notFound)
            task.didReceive(Data("Not found: \(subpath)".utf8))
            finishTask(task)
            return
        }

        do {
            let data = try Data(contentsOf: fileURL, options: .mappedIfSafe)
            guard isTaskActive(task) else { return }
            task.didReceive(data)
            finishTask(task)
        } catch {
            guard isTaskActive(task) else { return }
            task.didFailWithError(error)
            finishTask(task)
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

    private func isTaskActive(_ task: WKURLSchemeTask) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return activeTasks.contains(ObjectIdentifier(task))
    }

    private func finishTask(_ task: WKURLSchemeTask) {
        lock.lock()
        activeTasks.remove(ObjectIdentifier(task))
        lock.unlock()
        task.didFinish()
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
