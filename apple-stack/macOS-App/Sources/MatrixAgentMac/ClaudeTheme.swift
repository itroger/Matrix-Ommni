import SwiftUI

/// Claude Desktop / Claude Code Warm Dual-Theme Palette (Warm Parchment Light & Warm Obsidian Dark).
public struct ClaudePalette: Sendable {
    public let canvas: Color
    public let sidebar: Color
    public let surface: Color
    public let surfaceHover: Color
    public let surfaceActive: Color
    public let border: Color
    public let borderStrong: Color

    public let ink: Color
    public let inkMuted: Color
    public let inkDim: Color

    public let terracotta: Color
    public let terracottaHover: Color
    /// Web `terracotta-fg`: foreground paired with terracotta/amber fills —
    /// white in light scheme, near-black in dark scheme.
    public let terracottaFg: Color
    public let amber: Color
    public let sage: Color
    public let crimson: Color

    public static let light = ClaudePalette(
        canvas: Color(hex: 0xFAF8F4),
        sidebar: Color(hex: 0xF2EFE9),
        surface: Color(hex: 0xFFFFFF),
        surfaceHover: Color(hex: 0xF5F2EC),
        surfaceActive: Color(hex: 0xECE7DE),
        border: Color(hex: 0xE4DFD5),
        borderStrong: Color(hex: 0xCFC8BC),
        ink: Color(hex: 0x1E1D1A),
        inkMuted: Color(hex: 0x5C574F),
        inkDim: Color(hex: 0x8B847A),
        terracotta: Color(hex: 0xC86242),
        terracottaHover: Color(hex: 0xB85637),
        terracottaFg: .white,
        amber: Color(hex: 0xB87B28),
        sage: Color(hex: 0x3D8B52),
        crimson: Color(hex: 0xC44848)
    )

    public static let dark = ClaudePalette(
        canvas: Color(hex: 0x1A1916),
        sidebar: Color(hex: 0x141311),
        surface: Color(hex: 0x23211D),
        surfaceHover: Color(hex: 0x2B2823),
        surfaceActive: Color(hex: 0x332F29),
        border: Color(hex: 0x312E28),
        borderStrong: Color(hex: 0x4A453C),
        ink: Color(hex: 0xECE7DF),
        inkMuted: Color(hex: 0xA8A095),
        inkDim: Color(hex: 0x766F66),
        terracotta: Color(hex: 0xD97757),
        terracottaHover: Color(hex: 0xE28769),
        terracottaFg: Color(hex: 0x141311),
        amber: Color(hex: 0xE0A458),
        sage: Color(hex: 0x6FAF7B),
        crimson: Color(hex: 0xD96B6B)
    )

    public static func forScheme(_ scheme: ColorScheme) -> ClaudePalette {
        scheme == .dark ? .dark : .light
    }
}

/// A plain-looking button whose entire label bounds are hit-testable.
/// macOS' built-in `.plain` style only registers clicks on rendered content
/// (i.e. the text glyphs), which makes touch/click targets far too small.
/// Applying `contentShape(Rectangle())` here makes the whole component —
/// padding, background and all — clickable, matching the Web client.
public struct WideHitPlainButtonStyle: ButtonStyle {
    public init() {}

    public func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .contentShape(Rectangle())
    }
}

public extension ButtonStyle where Self == WideHitPlainButtonStyle {
    static var wideHitPlain: WideHitPlainButtonStyle { WideHitPlainButtonStyle() }
}

public extension Color {
    init(hex: UInt32, opacity: Double = 1.0) {
        let r = Double((hex >> 16) & 0xFF) / 255.0
        let g = Double((hex >> 8) & 0xFF) / 255.0
        let b = Double(hex & 0xFF) / 255.0
        self.init(.sRGB, red: r, green: g, blue: b, opacity: opacity)
    }
}

/// Time-grouping helpers matching Claude Desktop & Web history rail.
public enum HistoryBucket: String, CaseIterable, Sendable {
    case today = "今天"
    case yesterday = "昨天"
    case last7Days = "过去 7 天"
    case earlier = "更早"

    public static func bucket(for iso: String) -> HistoryBucket {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let date = formatter.date(from: iso) ?? ISO8601DateFormatter().date(from: iso)
        guard let date else { return .earlier }

        let cal = Calendar.current
        if cal.isDateInToday(date) { return .today }
        if cal.isDateInYesterday(date) { return .yesterday }
        if let sevenDaysAgo = cal.date(byAdding: .day, value: -7, to: cal.startOfDay(for: Date())),
           date >= sevenDaysAgo {
            return .last7Days
        }
        return .earlier
    }

    public static func relativeTime(for iso: String) -> String {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let date = formatter.date(from: iso) ?? ISO8601DateFormatter().date(from: iso)
        guard let date else { return "" }
        let sec = max(0, Int(Date().timeIntervalSince(date)))
        if sec < 60 { return "刚刚" }
        let min = sec / 60
        if min < 60 { return "\(min)m" }
        let hr = min / 60
        if hr < 24 { return "\(hr)h" }
        let day = hr / 24
        if day < 7 { return "\(day)d" }
        let df = DateFormatter()
        df.dateFormat = "M/d"
        return df.string(from: date)
    }
}
