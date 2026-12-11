import Foundation

/// Shared ISO-8601 helpers. Reusing two formatters avoids re-instantiating
/// `ISO8601DateFormatter` on every transcript timestamp / span conversion.
public enum ISO8601 {
    /// Internet date-time with fractional seconds (server timestamps).
    /// Configured once and only read afterwards; `ISO8601DateFormatter` is
    /// not marked `Sendable` by Foundation, so opt out explicitly.
    nonisolated(unsafe) public static let fractional: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter
    }()

    /// Internet date-time without fractional seconds (fallback parser).
    nonisolated(unsafe) public static let plain = ISO8601DateFormatter()

    /// Parses a timestamp, tolerating both fractional and whole-second forms.
    public static func date(from value: String) -> Date? {
        fractional.date(from: value) ?? plain.date(from: value)
    }

    /// Formats a date using the fractional-seconds server convention.
    public static func string(from date: Date) -> String {
        fractional.string(from: date)
    }

    /// Current time formatted for API payloads / optimistic local entries.
    public static func nowString() -> String {
        fractional.string(from: Date())
    }
}
