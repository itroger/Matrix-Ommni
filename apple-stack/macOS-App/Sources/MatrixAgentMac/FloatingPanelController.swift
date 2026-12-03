import AppKit
import SwiftUI

/// Borderless, translucent Spotlight-style `NSPanel` for instant Matrix Agent invocation.
@MainActor
public final class FloatingPanelController: NSObject, NSWindowDelegate {
    private var panel: NSPanel?

    public func toggle<Content: View>(@ViewBuilder content: () -> Content) {
        if let panel, panel.isVisible {
            hide()
            return
        }
        show(content: content)
    }

    public func show<Content: View>(@ViewBuilder content: () -> Content) {
        let hostingView = NSHostingView(rootView: content())
        hostingView.translatesAutoresizingMaskIntoConstraints = false

        let targetPanel: NSPanel
        if let existing = panel {
            targetPanel = existing
            existing.contentView = makeVibrancyContainer(wrapping: hostingView)
        } else {
            let created = KeyablePanel(
                contentRect: NSRect(x: 0, y: 0, width: 700, height: 520),
                styleMask: [.nonactivatingPanel, .titled, .fullSizeContentView],
                backing: .buffered,
                defer: false
            )
            created.titleVisibility = .hidden
            created.titlebarAppearsTransparent = true
            created.isMovableByWindowBackground = true
            created.level = .floating
            created.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
            created.isOpaque = false
            created.backgroundColor = .clear
            created.hasShadow = true
            created.delegate = self
            created.contentView = makeVibrancyContainer(wrapping: hostingView)
            self.panel = created
            targetPanel = created
        }

        centerOnActiveScreen(targetPanel)
        targetPanel.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    public func hide() {
        panel?.orderOut(nil)
    }

    public func windowDidResignKey(_ notification: Notification) {
        hide()
    }

    private func makeVibrancyContainer(wrapping child: NSView) -> NSVisualEffectView {
        let effect = NSVisualEffectView()
        effect.material = .hudWindow
        effect.blendingMode = .behindWindow
        effect.state = .active
        effect.wantsLayer = true
        effect.layer?.cornerRadius = 18
        effect.layer?.masksToBounds = true
        effect.addSubview(child)
        NSLayoutConstraint.activate([
            child.leadingAnchor.constraint(equalTo: effect.leadingAnchor),
            child.trailingAnchor.constraint(equalTo: effect.trailingAnchor),
            child.topAnchor.constraint(equalTo: effect.topAnchor),
            child.bottomAnchor.constraint(equalTo: effect.bottomAnchor)
        ])
        return effect
    }

    private func centerOnActiveScreen(_ window: NSWindow) {
        let mouseLocation = NSEvent.mouseLocation
        let screen = NSScreen.screens.first { NSMouseInRect(mouseLocation, $0.frame, false) } ?? NSScreen.main
        guard let visible = screen?.visibleFrame else { return }
        let x = visible.midX - window.frame.width / 2
        let y = visible.midY - window.frame.height / 2 + 60
        window.setFrameOrigin(NSPoint(x: x, y: y))
    }
}

private final class KeyablePanel: NSPanel {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { true }

    override func cancelOperation(_ sender: Any?) {
        orderOut(nil)
    }
}
