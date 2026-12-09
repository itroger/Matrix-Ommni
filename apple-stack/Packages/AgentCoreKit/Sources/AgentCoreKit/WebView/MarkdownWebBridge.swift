import Foundation
import Observation
import WebKit
#if canImport(AppKit)
import AppKit
#elseif canImport(UIKit)
import UIKit
#endif

// MARK: - Bridge protocol models (mirror of native-bridge.ts, versioned)

/// Wire envelope for every Swift → JS command.
struct BridgeCommand: Encodable {
    let v: Int = 1
    let type: String
    var payload: Payload

    enum Payload: Encodable {
        case setMessages([ChatMessageWire])
        case appendChunk(messageId: String, delta: String, target: String)
        case finishStream(messageId: String, usage: TokenUsageWire?)
        case setTheme(theme: String, fontSize: Int)
        case upsertMessage(ChatMessageWire)

        enum CodingKeys: String, CodingKey {
            case messages, message, messageId, delta, target, usage, theme, fontSize
        }

        func encode(to encoder: Encoder) throws {
            var c = encoder.container(keyedBy: CodingKeys.self)
            switch self {
            case .setMessages(let m):       try c.encode(m, forKey: .messages)
            case .appendChunk(let id, let d, let t):
                try c.encode(id, forKey: .messageId)
                try c.encode(d, forKey: .delta)
                try c.encode(t, forKey: .target)
            case .finishStream(let id, let u):
                try c.encode(id, forKey: .messageId)
                try c.encodeIfPresent(u, forKey: .usage)
            case .setTheme(let t, let s):
                try c.encode(t, forKey: .theme)
                try c.encode(s, forKey: .fontSize)
            case .upsertMessage(let m):
                try c.encode(m, forKey: .message)
            }
        }
    }
}

public struct ChatMessageWire: Codable, Sendable, Identifiable, Equatable {
    public enum Role: String, Codable, Sendable {
        case user, assistant, reasoning, tool
    }
    public enum ToolStatus: String, Codable, Sendable {
        case running, succeeded, failed
    }
    public enum StreamState: String, Codable, Sendable {
        case idle, streaming, done
    }

    public var id: String
    public var role: Role
    /// Stable ordering key across incremental pushes.
    public var order: Int
    public var content: String
    /// Reasoning trace shown inside the collapsible block.
    public var reasoning: String?
    public var toolName: String?
    public var toolStatus: ToolStatus?
    /// Tool invocation args and raw result payload for legacy (parts-less)
    /// tool rows — the web layer feeds them into the shared
    /// ImageGenerationCard / ToolCallRow, exactly like the Web host's
    /// `entry.tools`.
    public var args: [String: JSONValue]?
    public var result: JSONValue?
    /// Tool start time (ISO). Tool rows reuse `completedAt` for completion.
    public var startedAt: String?
    public var streamState: StreamState
    /// Authoritative ordered parts of an assistant turn. When present the
    /// web layer renders the shared `PartsTimeline` (todo / question cards,
    /// activity folding) exactly like the Web workbench.
    public var parts: [TranscriptPart]?
    public var elapsedSec: String?
    /// Turn interaction mode ("chat" / "code") for the metadata row.
    public var mode: String?
    /// Full model id; the web layer renders the shortened form.
    public var modelId: String?
    /// Turn creation time (ISO) for the quiet clock label.
    public var createdAt: String?
    /// Turn completion time (ISO); the clock label prefers this.
    public var completedAt: String?
    /// Owning transcript entry id — the target for the regenerate intent.
    public var turnId: String?
    /// Token usage reported when the turn completed (cloud models).
    public var usage: TokenUsageWire?
    public var error: String?
    public var interrupted: Bool?
    /// The answerable question is shown natively; hide the running card.
    public var hideRunningQuestion: Bool?
    /// The turn contains an image tool; the web layer hides the closing
    /// prose so the generated image is the only answer content (Web parity).
    public var hideText: Bool?

    public init(
        id: String, role: Role, order: Int, content: String,
        reasoning: String? = nil, toolName: String? = nil,
        toolStatus: ToolStatus? = nil, streamState: StreamState = .done,
        parts: [TranscriptPart]? = nil, elapsedSec: String? = nil,
        mode: String? = nil, modelId: String? = nil,
        createdAt: String? = nil, completedAt: String? = nil,
        turnId: String? = nil, usage: TokenUsageWire? = nil,
        error: String? = nil, interrupted: Bool? = nil,
        hideRunningQuestion: Bool? = nil,
        hideText: Bool? = nil,
        args: [String: JSONValue]? = nil, result: JSONValue? = nil,
        toolStartedAt: String? = nil, toolCompletedAt: String? = nil
    ) {
        self.id = id
        self.role = role
        self.order = order
        self.content = content
        self.reasoning = reasoning
        self.toolName = toolName
        self.toolStatus = toolStatus
        self.streamState = streamState
        self.parts = parts
        self.elapsedSec = elapsedSec
        self.mode = mode
        self.modelId = modelId
        self.createdAt = createdAt
        self.completedAt = completedAt
        self.turnId = turnId
        self.usage = usage
        self.error = error
        self.interrupted = interrupted
        self.hideRunningQuestion = hideRunningQuestion
        self.hideText = hideText
        self.args = args
        self.result = result
        self.startedAt = toolStartedAt
        // Tool rows reuse the turn-level `completedAt` for completion time.
        self.completedAt = toolCompletedAt ?? completedAt
    }
}

public struct TokenUsageWire: Codable, Sendable, Equatable {
    public var promptTokens: Int
    public var completionTokens: Int
    public var totalTokens: Int

    public init(promptTokens: Int, completionTokens: Int, totalTokens: Int) {
        self.promptTokens = promptTokens
        self.completionTokens = completionTokens
        self.totalTokens = totalTokens
    }
}

/// JS → Swift events decoded from `webkit.messageHandlers.bridge`.
public enum NativeEvent: Sendable {
    case ready
    case copyCode(code: String, language: String?)
    case openLink(url: String)
    case fileAction(action: String, filePath: String, line: Int?)
    case regenerate(messageId: String)
    /// User-prompt action bar: recall (truncate + refill the composer).
    case recallMessage(messageId: String)
    /// User-prompt action bar: edit-and-resend (content already edited inline).
    case editMessage(messageId: String, content: String)
    case contentHeightChanged(height: Double)
    case scrollBottomChanged(isAtBottom: Bool)
    case error(message: String)
}

// MARK: - Bridge

/// Single-instance WKWebView controller for streaming AI chat rendering.
///
/// Lifecycle guarantees:
/// - The whole conversation stream uses exactly one resident `WKWebView`.
/// - Before the JS `ready` event every outgoing command is buffered, and the
///   pending session is flushed atomically on ready (cold-start race fix).
/// - `appendChunk` deltas are coalesced on a ~55 ms cadence per
///   (messageId, target) pair before crossing the bridge.
/// - A WebContent process crash (`webViewWebContentProcessDidTerminate`)
///   triggers a transparent reload plus state replay.
@MainActor
@Observable
public final class MarkdownWebBridge: NSObject {

    public struct Configuration: Sendable {
        public var theme: String = "light"
        public var fontSize: Int = 15
        public var schemeHost: String = "local"
        public var rootSubdirectory: String = "WebAssets"
        /// Translucent-host mode (macOS floating launcher): injects
        /// `data-translucent="true"` on the document root at documentStart
        /// so the render bundle's page background turns transparent and
        /// the WKWebView blends into the vibrancy panel behind it.
        public var translucentBackground: Bool = false
        public init() {}
    }

    // Observable state for SwiftUI consumers (loading shimmer, scroll pinning…)
    public private(set) var isWebReady = false
    public private(set) var isAtBottom = true
    public private(set) var lastCopiedCode: String?

    /// Hijacked native intents forwarded to the app layer.
    public var onCopyCode: ((String, String?) -> Void)?
    public var onOpenLink: ((URL) -> Void)?
    public var onFileAction: ((String, String, Int?) -> Void)?
    /// Per-message regenerate request (`turnId` of the assistant entry).
    public var onRegenerate: ((String) -> Void)?
    /// User-prompt recall request (entry id of the user message). The host
    /// truncates the transcript after it and refills the composer.
    public var onRecallMessage: ((String) -> Void)?
    /// User-prompt edit-and-resend request (entry id + edited content).
    public var onEditMessage: ((String, String) -> Void)?

    public let webView: WKWebView
    private(set) var config: Configuration
    private let schemeHandler: LocalAssetSchemeHandler

    /// Cold-start queue: survives until JS reports `ready`.
    private var pendingCommands: [BridgeCommand] = []

    /// Per (messageId, target) coalescing buffers. 55 ms ≈ stream-friendly,
    /// below the ~16 ms vs. overhead knee and above per-token spam.
    private struct ChunkBuffer {
        var delta: String = ""
        var flushTask: Task<Void, Never>?
    }
    private var chunkBuffers: [String: ChunkBuffer] = [:]
    private let chunkFlushInterval: Duration = .milliseconds(55)

    /// Coalesced per-message replacements (latest wins), flushed together.
    private var pendingUpserts: [String: ChatMessageWire] = [:]
    private var upsertFlushTask: Task<Void, Never>?

    /// Latest full snapshot for post-crash replay.
    private var latestMessages: [ChatMessageWire] = []

    private var navigationDelegateBox: BridgeNavigationDelegate!

    public init(configuration: Configuration = Configuration()) {
        self.config = configuration
        self.schemeHandler = LocalAssetSchemeHandler(
            rootSubdirectory: configuration.rootSubdirectory,
            allowedOrigin: "app://\(configuration.schemeHost)"
        )

        let userContentController = WKUserContentController()
        // Initial CSS variables at documentStart — beats first paint, so the
        // web layer never flashes the wrong theme on cold boot.
        // Translucent hosts additionally mark the document root so the page
        // background (theme.css `html, body { background-color: var(--cl-canvas) }`)
        // is overridden to transparent before the first paint.
        let themeBootstrap = """
        (() => {
          document.documentElement.dataset.bridgeTheme = "\(configuration.theme)";
          \(configuration.translucentBackground ? #"document.documentElement.dataset.translucent = "true";"# : "")
          document.documentElement.style.setProperty('--native-font-size', "\(configuration.fontSize)px");
        })();
        """
        userContentController.addUserScript(
            WKUserScript(source: themeBootstrap, injectionTime: .atDocumentStart, forMainFrameOnly: true)
        )
        // The handler is boxed weakly to avoid the classic retain cycle
        // (WKUserContentController strongly retains script message handlers).
        // Wiring happens after super.init below.

        let webConfig = WKWebViewConfiguration()
        webConfig.userContentController = userContentController
        webConfig.setURLSchemeHandler(schemeHandler, forURLScheme: "app")

        let webView = WKWebView(frame: .zero, configuration: webConfig)
        #if canImport(AppKit)
        // Transparent so the web content blends into the SwiftUI window
        // background on macOS.
        webView.setValue(false, forKey: "drawsBackground")
        #else
        webView.isOpaque = false
        webView.backgroundColor = .clear
        webView.scrollView.backgroundColor = .clear
        #endif
        // Production hardening + dev tooling toggles are documented in
        // MarkdownSessionWebView; inspector stays on in DEBUG builds.
        #if DEBUG
        webView.isInspectable = true
        #endif

        self.webView = webView

        let navDelegate = BridgeNavigationDelegate()
        webView.navigationDelegate = navDelegate
        self.navigationDelegateBox = navDelegate

        super.init()

        // Retained strongly by the user content controller; the box holds
        // only a weak owner, so no cycle.
        userContentController.add(
            WeakScriptMessageHandler(
                owner: self,
                expectedScheme: "app",
                expectedHost: configuration.schemeHost
            ),
            name: "bridge"
        )

        navDelegate.bridge = self
        navDelegate.onOpenLink = { [weak self] url in
            self?.handleOpenLink(url)
        }
        loadInitialPage()
    }

    // MARK: - Public API (Swift semantics → JSON bridge)

    /// Full load / session switch. Does NOT touch the WebView itself; only
    /// state flows through the bridge, keeping the single instance alive.
    public func setMessages(_ messages: [ChatMessageWire]) {
        // A full snapshot supersedes any queued per-message upserts.
        upsertFlushTask?.cancel()
        upsertFlushTask = nil
        pendingUpserts.removeAll()
        latestMessages = messages
        send(.init(type: "setMessages", payload: .setMessages(messages)))
    }

    /// Replace one message wholesale (parts-based turns). Coalesced per
    /// message on the same ~55 ms cadence as chunks; the latest value wins.
    public func upsertMessage(_ message: ChatMessageWire) {
        if let idx = latestMessages.firstIndex(where: { $0.id == message.id }) {
            latestMessages[idx] = message
        } else {
            latestMessages.append(message)
        }
        let isNew = pendingUpserts[message.id] == nil
        pendingUpserts[message.id] = message
        guard isNew, upsertFlushTask == nil else { return }
        upsertFlushTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 55_000_000)
            self?.flushUpserts()
        }
    }

    private func flushUpserts() {
        upsertFlushTask?.cancel()
        upsertFlushTask = nil
        let queued = pendingUpserts.values.sorted { $0.order < $1.order }
        pendingUpserts.removeAll()
        for message in queued {
            send(.init(type: "upsertMessage", payload: .upsertMessage(message)))
        }
    }

    /// Stream a delta. Coalesced on a 55 ms cadence before hitting JS so
    /// Streamdown renders in near-batches instead of per-token.
    public func appendChunk(messageId: String, delta: String, target: String = "content") {
        let key = "\(messageId):\(target)"
        var buffer = chunkBuffers[key] ?? ChunkBuffer()
        buffer.delta += delta
        if buffer.flushTask == nil {
            buffer.flushTask = Task { [weak self] in
                try? await Task.sleep(nanoseconds: 55_000_000)
                self?.flushChunk(key: key)
            }
        }
        chunkBuffers[key] = buffer
    }

    /// Terminate a stream: final AST close-out + full syntax highlighting.
    public func finishStream(messageId: String, usage: TokenUsageWire? = nil) {
        // Flush any in-flight delta first so ordering holds.
        flushChunkNow(key: "\(messageId):content")
        flushChunkNow(key: "\(messageId):reasoning")
        send(.init(type: "finishStream", payload: .finishStream(messageId: messageId, usage: usage)))
    }

    /// Live appearance sync (dark/light + font size).
    public func setTheme(_ theme: String, fontSize: Int) {
        config.theme = theme
        config.fontSize = fontSize
        send(.init(type: "setTheme", payload: .setTheme(theme: theme, fontSize: fontSize)))
    }

    // MARK: - Chunk coalescing

    private func flushChunk(key: String) {
        chunkBuffers[key]?.flushTask = nil
        flushChunkNow(key: key)
    }

    private func flushChunkNow(key: String) {
        guard var buffer = chunkBuffers[key], !buffer.delta.isEmpty else {
            chunkBuffers[key]?.flushTask?.cancel()
            chunkBuffers[key] = nil
            return
        }
        let delta = buffer.delta
        buffer.delta = ""
        chunkBuffers[key] = buffer

        // Message IDs themselves contain ':' (e.g. "entryId:partId:diff:x"),
        // while the target is a fixed leaf token ("content"/"reasoning"),
        // so the key must be split from the RIGHT — a left split would
        // truncate the ID and corrupt the target.
        let messageId: String
        let target: String
        if let sep = key.lastIndex(of: ":") {
            messageId = String(key[key.startIndex..<sep])
            let tail = String(key[key.index(after: sep)...])
            target = tail.isEmpty ? "content" : tail
        } else {
            messageId = key
            target = "content"
        }
        send(.init(type: "appendChunk", payload: .appendChunk(messageId: messageId, delta: delta, target: target)))
    }

    // MARK: - Transport

    private func send(_ command: BridgeCommand) {
        guard isWebReady else {
            pendingCommands.append(command)
            return
        }
        do {
            let data = try JSONEncoder().encode(command)
            // The encoded JSON object literal is itself a valid JS
            // expression, so we can interpolate it directly — no escaping
            // hazards, and it sidesteps the `[String: Any]` Sendable
            // friction of callAsyncJavaScript. `dispatch` takes a JSON
            // STRING (wire.ts contract), so stringify the literal first.
            let js = "window.NativeBridge.dispatch(JSON.stringify(\(String(decoding: data, as: UTF8.self))))"
            webView.evaluateJavaScript(js) { _, error in
                // Fire-and-forget; failures surface via bridge error events.
                if let error {
                    NSLog("[MarkdownWebBridge] dispatch failed: %@", String(describing: error))
                }
            }
        } catch {
            #if DEBUG
            print("[MarkdownWebBridge] encode failed: \(error)")
            #endif
        }
    }

    // MARK: - Incoming events (JS → Swift)

    fileprivate func handleNativeEvent(_ event: NativeEvent) {
        switch event {
        case .ready:
            isWebReady = true
            #if DEBUG
            NSLog("[MarkdownWebBridge] ready — flushing %d buffered commands", pendingCommands.count)
            #endif
            let queued = pendingCommands
            pendingCommands.removeAll()
            for command in queued { send(command) }

        case .copyCode(let code, let language):
            copyToSystemPasteboard(code)
            lastCopiedCode = code
            onCopyCode?(code, language)

        case .openLink(let urlString):
            if let url = URL(string: urlString) { handleOpenLink(url) }

        case .fileAction(let action, let path, let line):
            onFileAction?(action, path, line)

        case .regenerate(let messageId):
            onRegenerate?(messageId)

        case .recallMessage(let messageId):
            onRecallMessage?(messageId)

        case .editMessage(let messageId, let content):
            onEditMessage?(messageId, content)

        case .contentHeightChanged(let height):
            #if DEBUG
            print("[MarkdownWebBridge] contentHeightChanged \(height)")
            #endif

        case .scrollBottomChanged(let atBottom):
            isAtBottom = atBottom

        case .error(let message):
            #if DEBUG
            NSLog("[MarkdownWebBridge] js error: %@", message)
            #endif
        }
    }

    private func handleOpenLink(_ url: URL) {
        // Only http(s) leaves the app; app:// stays internal.
        guard url.scheme == "http" || url.scheme == "https" else { return }
        onOpenLink?(url)
    }

    private func copyToSystemPasteboard(_ text: String) {
        #if canImport(AppKit)
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
        #else
        UIPasteboard.general.string = text
        #endif
    }

    // MARK: - Crash recovery

    /// Called by the hosting NSView/UIView wrapper when the system reclaims
    /// the WebContent process. Reloads and replays the current session so
    /// the user never sees a dead gray rectangle.
    public func handleWebContentProcessTermination() {
        isWebReady = false
        pendingCommands.removeAll()
        for buffer in chunkBuffers.values {
            buffer.flushTask?.cancel()
        }
        chunkBuffers.removeAll()
        pendingUpserts.removeAll()
        upsertFlushTask?.cancel()
        upsertFlushTask = nil
        // Compress the snapshot into one replayable state push, then reload.
        let snapshot = latestMessages
        pendingCommands.append(
            .init(type: "setMessages", payload: .setMessages(snapshot))
        )
        loadInitialPage()
    }

    private func loadInitialPage() {
        let base = URL(string: "app://\(config.schemeHost)/index.html")!
        webView.load(URLRequest(url: base))
    }
}

// MARK: - Navigation: block external hops, hand links to the OS

@MainActor
private final class BridgeNavigationDelegate: NSObject, WKNavigationDelegate, Sendable {
    weak var bridge: MarkdownWebBridge?
    var onOpenLink: ((URL) -> Void)?

    nonisolated func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void
    ) {
        // WKNavigationDelegate callbacks arrive on the main thread; the
        // protocol requirement itself is nonisolated, so bridge over.
        MainActor.assumeIsolated {
            let url = navigationAction.request.url
            // Allow only our internal scheme and configured host to render in place.
            if let url,
               url.scheme?.lowercased() == "app",
               url.host?.lowercased() == bridge?.config.schemeHost.lowercased() {
                decisionHandler(.allow)
                return
            }
            // Anything external (target=_blank, window.open, redirects) goes to
            // the user's default browser, never the WebView itself.
            if let url, url.scheme == "http" || url.scheme == "https" {
                onOpenLink?(url)
            }
            decisionHandler(.cancel)
        }
    }

    /// The system reclaimed the WebContent process (memory pressure,
    /// per-tab limits). Reload and replay the current session state so the
    /// user sees zero interruption.
    nonisolated func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        MainActor.assumeIsolated {
            bridge?.handleWebContentProcessTermination()
        }
    }
}

// MARK: - Weak message-handler box (breaks the WKUserContentController retain cycle)

private final class WeakScriptMessageHandler: NSObject, WKScriptMessageHandler, @unchecked Sendable {
    // Weak on purpose: WKUserContentController retains its handlers strongly;
    // a strong owner here would keep the whole bridge (and WebView) alive
    // forever. We only touch it from @MainActor tasks below.
    private weak var owner: MarkdownWebBridge?
    private let expectedScheme: String
    private let expectedHost: String

    init(owner: MarkdownWebBridge, expectedScheme: String, expectedHost: String) {
        self.owner = owner
        self.expectedScheme = expectedScheme.lowercased()
        self.expectedHost = expectedHost.lowercased()
        super.init()
    }

    func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage
    ) {
        // Only accept bridge events from the top-level frame of our own bundle origin.
        guard message.frameInfo.isMainFrame else { return }
        let origin = message.frameInfo.securityOrigin
        guard origin.protocol.lowercased() == expectedScheme,
              origin.host.lowercased() == expectedHost else {
            return
        }
        // `message.body` is non-Sendable `Any`; decode to a Sendable
        // NativeEvent *before* hopping to the bridge's @MainActor isolation.
        let event = Self.decode(raw: message.body)
        Task { @MainActor [weak self] in
            self?.owner?.handleNativeEvent(event)
        }
    }

    private nonisolated static func decode(raw: Any) -> NativeEvent {
        guard let dict = raw as? [String: Any],
              let type = dict["event"] as? String else {
            return .error(message: "malformed bridge message")
        }
        switch type {
        case "ready":
            return .ready
        case "copyCode":
            let language = dict["language"] as? String
            guard let code = dict["code"] as? String else { break }
            return .copyCode(code: code, language: language)
        case "openLink":
            guard let url = dict["url"] as? String else { break }
            return .openLink(url: url)
        case "fileAction":
            guard let action = dict["action"] as? String,
                  let filePath = dict["filePath"] as? String else { break }
            let line = dict["line"] as? Int
            return .fileAction(action: action, filePath: filePath, line: line)
        case "regenerate":
            guard let messageId = dict["messageId"] as? String else { break }
            return .regenerate(messageId: messageId)
        case "recallMessage":
            guard let messageId = dict["messageId"] as? String else { break }
            return .recallMessage(messageId: messageId)
        case "editMessage":
            guard let messageId = dict["messageId"] as? String,
                  let content = dict["content"] as? String else { break }
            return .editMessage(messageId: messageId, content: content)
        case "contentHeightChanged":
            guard let height = (dict["height"] as? NSNumber)?.doubleValue else { break }
            return .contentHeightChanged(height: height)
        case "scrollBottomChanged":
            guard let atBottom = dict["isAtBottom"] as? Bool else { break }
            return .scrollBottomChanged(isAtBottom: atBottom)
        case "error":
            return .error(message: (dict["message"] as? String) ?? "unknown js error")
        default:
            return .error(message: "unknown event \(type)")
        }
        return .error(message: "malformed payload for \(type)")
    }
}
