import AppKit
import QuartzCore
import SwiftUI

/// Borderless, translucent Spotlight-style `NSPanel` for instant Matrix Agent invocation.
@MainActor
public final class FloatingPanelController: NSObject, NSWindowDelegate {
    /// Corner radius shared with the SwiftUI launcher surface
    /// (`LauncherView` clips its content with the same 20pt radius).
    private static let cornerRadius: CGFloat = 20

    private var panel: NSPanel?

    /// Esc policy, aligned with the Web composer: return `true` when the
    /// key press was consumed (e.g. abort a running generation); returning
    /// `false` falls back to the panel's default hide.
    public var escapeHandler: (() -> Bool)?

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
                contentRect: NSRect(x: 0, y: 0, width: 720, height: 560),
                styleMask: [.nonactivatingPanel, .borderless],
                backing: .buffered,
                defer: false
            )
            created.isMovableByWindowBackground = true
            created.level = .floating
            created.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
            created.isOpaque = false
            created.backgroundColor = .clear
            created.hasShadow = true
            created.delegate = self
            created.escapeAction = { [weak self] in self?.handlePanelEscape() }
            created.contentView = makeVibrancyContainer(wrapping: hostingView)
            self.panel = created
            targetPanel = created
        }

        if targetPanel.frame.origin == .zero || !isVisibleOnAnyScreen(targetPanel) {
            centerOnActiveScreen(targetPanel)
        }

        targetPanel.alphaValue = 0
        targetPanel.makeKeyAndOrderFront(nil)
        // Intentionally NOT calling NSApp.activate: the panel is a
        // `.nonactivatingPanel`, so it becomes key and receives keyboard
        // input without activating the app. Activating here would pull the
        // whole main window to the front and make ActiveAppContextReader
        // misreport "Matrix Agent" as the user's current app.
        NSAnimationContext.runAnimationGroup { context in
            context.duration = 0.16
            context.timingFunction = CAMediaTimingFunction(name: .easeOut)
            targetPanel.animator().alphaValue = 1
        }
    }

    /// Esc first consults `escapeHandler` (abort a running generation);
    /// only when it declines does the panel collapse — the same priority
    /// the Web composer gives Esc while streaming.
    private func handlePanelEscape() {
        if escapeHandler?() == true { return }
        hide()
    }

    public func hide() {
        panel?.orderOut(nil)
    }

    /// Restores the panel WITHOUT rebuilding its content view — used after
    /// a modal session (e.g. the workspace `NSOpenPanel`) ends and key
    /// focus must return to the launcher. Bypassing `show(content:)`
    /// keeps the mounted SwiftUI tree alive, so draft text, scroll
    /// position and web bridge state survive the round-trip.
    public func reveal() {
        guard let panel, !panel.isKeyWindow else { return }
        panel.makeKeyAndOrderFront(nil)
    }

    public func windowDidResignKey(_ notification: Notification) {
        // A modal session (workspace NSOpenPanel) legitimately steals key
        // focus from the launcher; keep the panel on screen while the
        // modal runs and let the caller `reveal()` it afterwards.
        guard NSApp.modalWindow == nil else { return }
        hide()
    }

    private func makeVibrancyContainer(wrapping child: NSView) -> RoundedVibrancyView {
        let effect = RoundedVibrancyView()
        effect.material = .hudWindow
        effect.blendingMode = .behindWindow
        effect.state = .active
        effect.cornerRadius = Self.cornerRadius
        effect.addSubview(child)
        NSLayoutConstraint.activate([
            child.leadingAnchor.constraint(equalTo: effect.leadingAnchor),
            child.trailingAnchor.constraint(equalTo: effect.trailingAnchor),
            child.topAnchor.constraint(equalTo: effect.topAnchor),
            child.bottomAnchor.constraint(equalTo: effect.bottomAnchor)
        ])
        return effect
    }

    private func isVisibleOnAnyScreen(_ window: NSWindow) -> Bool {
        NSScreen.screens.contains { $0.visibleFrame.intersects(window.frame) }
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

/// Vibrancy material shaped to the panel's rounded corners.
///
/// On recent macOS `NSVisualEffectView` ignores `layer.cornerRadius` /
/// `masksToBounds` and always paints a square backdrop, which shows up as a
/// square color block outside the rounded SwiftUI content. Apple's
/// supported mechanism for shaping the material itself is `maskImage`, so
/// the mask is (re)generated whenever the view geometry changes.
private final class RoundedVibrancyView: NSVisualEffectView {
    var cornerRadius: CGFloat = 20 {
        didSet { maskSize = .zero }
    }

    private var maskSize: NSSize = .zero

    override func layout() {
        super.layout()
        refreshCornerMask()
    }

    private func refreshCornerMask() {
        guard bounds.width > 0, bounds.height > 0, bounds.size != maskSize else { return }
        maskSize = bounds.size
        let radius = cornerRadius
        // The drawing handler must not capture `self` (the image would then
        // retain the view through the closure), so copy the radius out.
        maskImage = NSImage(size: bounds.size, flipped: false) { rect in
            NSBezierPath(roundedRect: rect, xRadius: radius, yRadius: radius).fill()
            return true
        }
        window?.invalidateShadow()
    }
}

private final class KeyablePanel: NSPanel {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { true }

    var escapeAction: (() -> Void)?

    override func cancelOperation(_ sender: Any?) {
        escapeAction?()
    }
}
