import AgentCoreKit
import AppKit
import ApplicationServices

/// Reads the frontmost macOS application name and currently selected text via Accessibility (`AXUIElement`).
@MainActor
public enum ActiveAppContextReader {
    public static func capture() -> PromptContext {
        let frontmost = NSWorkspace.shared.frontmostApplication
        let appName = frontmost?.localizedName
        var selectedText: String?

        if AXIsProcessTrusted(), let pid = frontmost?.processIdentifier {
            let appElement = AXUIElementCreateApplication(pid)
            var focusedRef: CFTypeRef?
            if AXUIElementCopyAttributeValue(
                appElement,
                kAXFocusedUIElementAttribute as CFString,
                &focusedRef
            ) == .success, let focusedElement = focusedRef {
                let axFocused = focusedElement as! AXUIElement
                var selectedRef: CFTypeRef?
                if AXUIElementCopyAttributeValue(
                    axFocused,
                    kAXSelectedTextAttribute as CFString,
                    &selectedRef
                ) == .success, let text = selectedRef as? String {
                    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
                    if !trimmed.isEmpty {
                        selectedText = String(trimmed.prefix(4000))
                    }
                }
            }
        }

        return PromptContext(activeApp: appName, selectedText: selectedText)
    }
}
