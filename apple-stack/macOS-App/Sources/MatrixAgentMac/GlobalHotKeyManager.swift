import AppKit
import Carbon.HIToolbox

/// Registers global macOS hotkeys via Carbon HIToolbox:
/// - `Option + Space`       -> Open Launcher in Chat Mode
/// - `Option + Shift + Space` -> Open Launcher in Code Mode
@MainActor
public final class GlobalHotKeyManager {
    public enum Trigger: Sendable {
        case chat
        case code
    }

    private var chatHotKeyRef: EventHotKeyRef?
    private var codeHotKeyRef: EventHotKeyRef?
    private var eventHandlerRef: EventHandlerRef?
    private var onTrigger: (@MainActor (Trigger) -> Void)?

    private static weak var sharedInstance: GlobalHotKeyManager?

    public init() {}

    public func register(onTrigger: @escaping @MainActor (Trigger) -> Void) {
        self.onTrigger = onTrigger
        Self.sharedInstance = self

        var eventSpec = EventTypeSpec(
            eventClass: OSType(kEventClassKeyboard),
            eventKind: UInt32(kEventHotKeyPressed)
        )

        let callback: EventHandlerUPP = { _, event, _ in
            guard let event else { return noErr }
            var hotKeyID = EventHotKeyID()
            let status = GetEventParameter(
                event,
                EventParamName(kEventParamDirectObject),
                EventParamType(typeEventHotKeyID),
                nil,
                MemoryLayout<EventHotKeyID>.size,
                nil,
                &hotKeyID
            )
            guard status == noErr else { return status }
            let id = hotKeyID.id
            Task { @MainActor in
                if id == 1 {
                    GlobalHotKeyManager.sharedInstance?.onTrigger?(.chat)
                } else if id == 2 {
                    GlobalHotKeyManager.sharedInstance?.onTrigger?(.code)
                }
            }
            return noErr
        }

        InstallEventHandler(
            GetApplicationEventTarget(),
            callback,
            1,
            &eventSpec,
            nil,
            &eventHandlerRef
        )

        let signature: OSType = 0x4D545831 // "MTX1"
        let spaceKeyCode = UInt32(kVK_Space)

        RegisterEventHotKey(
            spaceKeyCode,
            UInt32(optionKey),
            EventHotKeyID(signature: signature, id: 1),
            GetApplicationEventTarget(),
            0,
            &chatHotKeyRef
        )

        RegisterEventHotKey(
            spaceKeyCode,
            UInt32(optionKey | shiftKey),
            EventHotKeyID(signature: signature, id: 2),
            GetApplicationEventTarget(),
            0,
            &codeHotKeyRef
        )
    }

    public func unregister() {
        if let ref = chatHotKeyRef { UnregisterEventHotKey(ref) }
        if let ref = codeHotKeyRef { UnregisterEventHotKey(ref) }
        if let handler = eventHandlerRef { RemoveEventHandler(handler) }
        chatHotKeyRef = nil
        codeHotKeyRef = nil
        eventHandlerRef = nil
    }
}
