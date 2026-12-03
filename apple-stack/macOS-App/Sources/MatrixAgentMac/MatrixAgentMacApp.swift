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
    private let panelController = FloatingPanelController()
    private let hotKeyManager = GlobalHotKeyManager()
    var onRequestOpenMainWindow: (() -> Void)?

    func applicationDidFinishLaunching(_ notification: Notification) {
        // Dual-mode desktop app: appears in Dock with full main window AND lives in Menu Bar with global hotkeys
        NSApp.setActivationPolicy(.regular)
        store.start()

        hotKeyManager.register { [weak self] trigger in
            self?.openLauncher(mode: trigger == .code ? .code : .chat)
        }
    }

    func applicationWillTerminate(_ notification: Notification) {
        hotKeyManager.unregister()
        store.stop()
    }

    func openLauncher(mode: InteractionMode) {
        let context = ActiveAppContextReader.capture()
        if store.mode != mode {
            store.switchMode(mode)
        }
        panelController.toggle {
            LauncherView(
                store: store,
                capturedContext: context,
                onOpenMainWindow: { [weak self] in
                    self?.panelController.hide()
                    self?.onRequestOpenMainWindow?()
                },
                onDismiss: { [weak self] in self?.panelController.hide() }
            )
        }
    }
}
