import SwiftUI
import WebKit

/// SwiftUI wrapper around the single-instance streaming Markdown WebView.
///
/// The view is intentionally thin: all lifecycle (ready handshake, throttling,
/// crash recovery) lives in `MarkdownWebBridge` — including the
/// WebContent-process-termination relay, which is routed through the bridge's
/// own `WKNavigationDelegate`. This layer only:
/// - bridges AppKit/UIKit,
/// - keeps the background transparent,
/// - syncs system color scheme / Dynamic Type changes,
/// - forwards native intents via callbacks.
public struct MarkdownSessionWebView: View {
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.sizeCategory) private var sizeCategory

    /// Owned by the scene-level SwiftUI environment so exactly one bridge
    /// (and therefore one WKWebView) exists per conversation surface.
    @Environment(MarkdownWebBridge.self) private var bridge

    // Native intent callbacks (toast, default browser, IDE jump).
    var onCopyCode: ((String, String?) -> Void)? = nil
    var onOpenLink: ((URL) -> Void)? = nil
    var onFileAction: ((String, String, Int?) -> Void)? = nil
    /// Per-message regenerate request from the web action row.
    var onRegenerate: ((String) -> Void)?
    /// User-prompt recall request from the web action row (撤回).
    var onRecallMessage: ((String) -> Void)?
    /// User-prompt retry request for a failed send.
    var onRetryMessage: ((String) -> Void)?
    /// User-prompt edit-and-resend request from the web action row (编辑).
    var onEditMessage: ((String, String) -> Void)?

    public init(
        onCopyCode: ((String, String?) -> Void)? = nil,
        onOpenLink: ((URL) -> Void)? = nil,
        onFileAction: ((String, String, Int?) -> Void)? = nil,
        onRegenerate: ((String) -> Void)? = nil,
        onRecallMessage: ((String) -> Void)? = nil,
        onRetryMessage: ((String) -> Void)? = nil,
        onEditMessage: ((String, String) -> Void)? = nil
    ) {
        self.onCopyCode = onCopyCode
        self.onOpenLink = onOpenLink
        self.onFileAction = onFileAction
        self.onRegenerate = onRegenerate
        self.onRecallMessage = onRecallMessage
        self.onRetryMessage = onRetryMessage
        self.onEditMessage = onEditMessage
    }

    public var body: some View {
        WebViewRepresentable(bridge: bridge)
            // Transparent so the web content blends into the window.
            .ignoresSafeArea(.container, edges: .bottom)
            .onChange(of: colorScheme) { _, newScheme in
                bridge.setTheme(newScheme == .dark ? "dark" : "light",
                                fontSize: baseFontSize)
            }
            .onChange(of: sizeCategory) { _, _ in
                bridge.setTheme(colorScheme == .dark ? "dark" : "light",
                                fontSize: baseFontSize)
            }
            .onAppear {
                // Wire intents every time the surface appears (the bridge
                // outlives this view).
                bridge.onCopyCode = onCopyCode
                bridge.onOpenLink = onOpenLink
                bridge.onFileAction = onFileAction
                bridge.onRegenerate = onRegenerate
                bridge.onRecallMessage = onRecallMessage
                bridge.onRetryMessage = onRetryMessage
                bridge.onEditMessage = onEditMessage
                // Push the *current* appearance in case the system switched
                // while another surface was on screen.
                bridge.setTheme(colorScheme == .dark ? "dark" : "light",
                                fontSize: baseFontSize)
            }
    }

    private var baseFontSize: Int {
        // Map Dynamic Type into the web layer's px scale.
        switch sizeCategory {
        case .extraSmall, .small: return 13
        case .large, .extraLarge: return 16
        case .extraExtraLarge, .extraExtraExtraLarge: return 18
        default: return 15
        }
    }
}

// MARK: - Platform representable
//
// makeNSView/makeUIView simply hand back the bridge's resident WKWebView.
// Returning the same instance across SwiftUI updates is what keeps the
// WebContent process count at exactly one; nothing here may ever create a
// second WKWebView.

#if canImport(AppKit)
private struct WebViewRepresentable: NSViewRepresentable {
    let bridge: MarkdownWebBridge

    func makeNSView(context: Context) -> WKWebView { bridge.webView }

    func updateNSView(_ nsView: WKWebView, context: Context) {
        // Re-assert transparency; AppKit can reset it on theme changes.
        nsView.underPageBackgroundColor = .clear
    }
}
#else
private struct WebViewRepresentable: UIViewRepresentable {
    let bridge: MarkdownWebBridge

    func makeUIView(context: Context) -> WKWebView { bridge.webView }

    func updateUIView(_ uiView: WKWebView, context: Context) {
        // Pin content to the safe area so the web layer can draw under home
        // indicators without losing content.
        uiView.scrollView.contentInsetAdjustmentBehavior = .automatic
        uiView.isOpaque = false
        uiView.backgroundColor = .clear
        uiView.scrollView.backgroundColor = .clear
    }
}
#endif
