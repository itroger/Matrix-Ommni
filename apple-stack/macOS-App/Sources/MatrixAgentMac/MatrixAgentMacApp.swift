import AgentCoreKit
import AppKit
import SwiftUI

@main
struct MatrixAgentMacApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var delegate
    @Environment(\.openWindow) private var openWindow

    var body: some Scene {
        // Primary Desktop Window (Dock icon + Full Sidebar & Workbench)
        WindowGroup("Matrix Agent", id: "main") {
            MainWorkbenchView(store: delegate.store)
                // Scene-level bridge: exactly one resident WKWebView per
                // conversation surface; owned by the app delegate so the
                // WebContent process survives window re-creation.
                .environment(delegate.webBridge)
                .onAppear {
                    delegate.onRequestOpenMainWindow = {
                        openWindow(id: "main")
                        NSApp.activate(ignoringOtherApps: true)
                    }
                }
        }
        .defaultSize(width: 1120, height: 740)
        .windowToolbarStyle(.unified)

        // Persistent Menu Bar Companion + Global Floating Launcher
        MenuBarExtra("Matrix Agent", systemImage: "square.grid.2x2") {
            Button("打开主窗口") {
                openWindow(id: "main")
                NSApp.activate(ignoringOtherApps: true)
            }
            Divider()
            Button("打开 Chat 悬浮窗 (⌥Space)") {
                delegate.openLauncher(mode: .chat)
            }
            Button("打开 Code 悬浮窗 (⌥⇧Space)") {
                delegate.openLauncher(mode: .code)
            }
            Divider()
            Text("连接状态：\(delegate.store.connectionState.rawValue)")
            if let health = delegate.store.health {
                Text("MLX: \(health.services.mlxLocal.ok ? "online" : "offline") · OpenCode: \(health.services.opencodeV2.ok ? "online" : "offline")")
            }
            Divider()
            Button("退出 Matrix Agent") {
                NSApp.terminate(nil)
            }
            .keyboardShortcut("q")
        }
    }
}

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
    let store = OmniSessionStore(configuration: .localDefault, platform: .macos)

    /// Fully isolated store for the floating launcher. The launcher must
    /// never touch the main window's session state: sharing one store meant
    /// ⌥Space ran `switchMode` → `startNewSession()` and silently wiped
    /// whatever Code session the workbench had in progress. The launcher
    /// owns its own SSE stream, session list and transcript.
    let launcherStore = OmniSessionStore(configuration: .localDefault, platform: .macos)

    /// Resident WKWebView bridge for the main workbench transcript. Seeded
    /// with the persisted appearance so the first paint already matches
    /// (Swift also injects a documentStart bootstrap for the same reason).
    ///
    /// Lazy: WKWebView must not be created inside `AppDelegate.init()`,
    /// which runs before `NSApplication` is fully set up — initializing
    /// WebKit that early is a reliable source of launch-time crashes
    /// (window/drag-region main-thread assertions under `swift run`, etc.).
    lazy var webBridge: MarkdownWebBridge = {
        var config = MarkdownWebBridge.Configuration()
        config.theme = Self.preferredTheme
        return MarkdownWebBridge(configuration: config)
    }()

    /// Second, fully independent bridge for the floating launcher. Same
    /// rendering bundle (`app://local/index.html`) and the same bridge
    /// class, but its own WKWebView, WebContent process, scheme handler
    /// and JS context — the launcher's transcript never shares state with
    /// the main window's webview, mirroring the launcher/store isolation.
    /// Owned by the app delegate so the WebContent process survives panel
    /// re-creation (show/hide remounts, not reloads).
    lazy var floatingWebBridge: MarkdownWebBridge = {
        var config = MarkdownWebBridge.Configuration()
        config.theme = Self.preferredTheme
        // Floating launcher only: the vibrancy NSPanel shows through the
        // webview (transparent page background via `data-translucent`), so
        // the transcript area shares the composer strip's surface instead
        // of sitting on an opaque `--cl-canvas` rectangle.
        config.translucentBackground = true
        return MarkdownWebBridge(configuration: config)
    }()

    private static var preferredTheme: String {
        let raw = UserDefaults.standard.string(forKey: "matrix-mac-theme") ?? "dark"
        return raw == "light" ? "light" : "dark"
    }

    private let panelController = FloatingPanelController()
    private let hotKeyManager = GlobalHotKeyManager()
    var onRequestOpenMainWindow: (() -> Void)?

    override init() {
        super.init()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        // Dual-mode desktop app: appears in Dock with full main window AND lives in Menu Bar with global hotkeys
        NSApp.setActivationPolicy(.regular)
        store.start()
        launcherStore.start()

        // Web-aligned Esc policy for the floating panel: while the launcher
        // is streaming, Esc aborts generation instead of collapsing.
        panelController.escapeHandler = { [weak self] in
            guard let self, self.launcherStore.isRunning else { return false }
            Task { await self.launcherStore.abortGeneration() }
            return true
        }

        hotKeyManager.register { [weak self] trigger in
            self?.openLauncher(mode: trigger == .code ? .code : .chat)
        }
    }

    func applicationWillTerminate(_ notification: Notification) {
        hotKeyManager.unregister()
        store.stop()
        launcherStore.stop()
    }

    func openLauncher(mode: InteractionMode) {
        // Capture the real frontmost app BEFORE any panel traffic. The panel
        // is non-activating (see FloatingPanelController), so "Matrix Agent"
        // can never become the frontmost app here and pollute the context.
        let context = ActiveAppContextReader.capture()
        if launcherStore.mode != mode {
            launcherStore.switchMode(mode)
        }
        panelController.toggle {
            LauncherView(
                store: launcherStore,
                capturedContext: context,
                onOpenMainWindow: { [weak self] in
                    self?.panelController.hide()
                    self?.onRequestOpenMainWindow?()
                },
                onDismiss: { [weak self] in self?.panelController.hide() },
                onPanelReveal: { [weak self] in self?.panelController.reveal() }
            )
            // The launcher hosts the SAME rendering component as the main
            // workbench (`MarkdownSessionWebView` reads the bridge from the
            // SwiftUI environment), but a separate, isolated instance.
            .environment(self.floatingWebBridge)
        }
    }
}
