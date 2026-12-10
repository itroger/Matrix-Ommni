import AppKit

/// Registers global macOS hotkeys via `NSEvent` monitors:
/// - `Option + Space`         -> Open Launcher in Chat Mode
/// - `Option + Shift + Space` -> Open Launcher in Code Mode
///
/// Global key monitoring requires the app to be trusted for Accessibility
/// (the app already asks for it when reading the frontmost selection).
@MainActor
public final class GlobalHotKeyManager {
    public enum Trigger: Sendable {
        case chat
        case code
    }

    private var globalMonitor: Any?
    private var localMonitor: Any?
    private var onTrigger: (@MainActor (Trigger) -> Void)?

    public init() {}

    public func register(onTrigger: @escaping @MainActor (Trigger) -> Void) {
        unregister()
        self.onTrigger = onTrigger

        globalMonitor = NSEvent.addGlobalMonitorForEvents(matching: .keyDown) { [weak self] event in
            let keyCode = event.keyCode
            let flags = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
            let isRepeat = event.isARepeat
            MainActor.assumeIsolated {
                _ = self?.handle(keyCode: keyCode, flags: flags, isRepeat: isRepeat)
            }
        }

        localMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
            let keyCode = event.keyCode
            let flags = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
            let isRepeat = event.isARepeat
            let handled = MainActor.assumeIsolated {
                self?.handle(keyCode: keyCode, flags: flags, isRepeat: isRepeat) ?? false
            }
            return handled ? nil : event
        }
    }

    public func unregister() {
        if let globalMonitor { NSEvent.removeMonitor(globalMonitor) }
        if let localMonitor { NSEvent.removeMonitor(localMonitor) }
        globalMonitor = nil
        localMonitor = nil
        onTrigger = nil
    }

    /// Returns true when the event matched a registered hotkey.
    private func handle(
        keyCode: UInt16,
        flags: NSEvent.ModifierFlags,
        isRepeat: Bool
    ) -> Bool {
        // Space (49) + only the modifiers we care about, so Caps Lock and
        // other incidental flags do not block the shortcut.
        let relevant = flags.intersection([.option, .shift, .command, .control])
        guard !isRepeat, keyCode == 49 else { return false }
        if relevant == [.option] {
            onTrigger?(.chat)
            return true
        }
        if relevant == [.option, .shift] {
            onTrigger?(.code)
            return true
        }
        return false
    }
}
