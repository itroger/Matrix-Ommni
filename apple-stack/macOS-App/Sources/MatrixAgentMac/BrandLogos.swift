import SwiftUI

// Official brand logos for model sources, shipped as vector images in
// `Resources/BrandLogos.xcassets` (the same official paths used by the Web
// workbench):
// - Muse © Meta (official muse.ai squiggle, blue gradient)
// - Gemma © Google (official blue gradient)
// - DeepSeek (official brand blue `#5786FE`)
// - FLUX © Black Forest Labs (monochrome template, tinted with the ink color)
//
// Serving them from the asset catalog means Xcode/actool owns SVG rasterization
// at every display scale instead of a hand-written path-data parser.

public enum BrandLogoKind: Sendable {
    case muse
    case gemma
    case deepSeek
    case flux

    var assetName: String {
        switch self {
        case .muse: "MuseLogo"
        case .gemma: "GemmaLogo"
        case .deepSeek: "DeepSeekLogo"
        case .flux: "FluxLogo"
        }
    }

    /// FLUX is a template image so callers can tint it like `currentColor`
    /// on the Web; the other marks keep their official brand colors.
    var isTemplate: Bool { self == .flux }
}

/// Muse © Meta — official blue gradient squiggle from the muse.ai app icon.
public struct MuseLogoView: View {
    var size: CGFloat = 14

    public init(size: CGFloat = 14) { self.size = size }

    public var body: some View {
        Image("MuseLogo", bundle: .module)
            .resizable()
            .interpolation(.high)
            .scaledToFit()
            .frame(width: size, height: size)
            .accessibilityLabel("Muse")
    }
}

/// Gemma © Google — official blue gradient logo
/// (`#446EFF → #2E96FF → #B1C5FF`, bottom-left to top-right).
public struct GemmaLogoView: View {
    var size: CGFloat = 14

    public init(size: CGFloat = 14) { self.size = size }

    public var body: some View {
        Image("GemmaLogo", bundle: .module)
            .resizable()
            .interpolation(.high)
            .scaledToFit()
            .frame(width: size, height: size)
            .accessibilityLabel("Gemma")
    }
}

/// DeepSeek — official whale mark in brand blue `#5786FE`.
public struct DeepSeekLogoView: View {
    var size: CGFloat = 14

    public init(size: CGFloat = 14) { self.size = size }

    public var body: some View {
        Image("DeepSeekLogo", bundle: .module)
            .resizable()
            .interpolation(.high)
            .scaledToFit()
            .frame(width: size, height: size)
            .accessibilityLabel("DeepSeek")
    }
}

/// FLUX © Black Forest Labs — official mountain mark, monochrome like the
/// Web `FluxIcon` (which inherits currentColor); pass the foreground ink.
public struct FluxLogoView: View {
    var size: CGFloat = 14
    var color: Color = .primary

    public init(size: CGFloat = 14, color: Color = .primary) {
        self.size = size
        self.color = color
    }

    public var body: some View {
        Image("FluxLogo", bundle: .module)
            .renderingMode(.template)
            .resizable()
            .interpolation(.high)
            .scaledToFit()
            .frame(width: size, height: size)
            .foregroundStyle(color)
            .accessibilityLabel("FLUX")
    }
}

// MARK: - Model → brand icon resolution

extension BrandLogoKind {
    /// Mirrors the Web picker's `modelBrandIcon` (`MODEL_BRAND_RULES` in
    /// `ts-stack/apps/web/src/components/icons.tsx`) for the brands bundled
    /// here: FLUX models resolve to the Black Forest Labs mark instead of the
    /// Gemma fallback. Unknown IDs fall back by source.
    public static func resolve(source: String, modelId: String?) -> BrandLogoKind {
        let id = (modelId ?? "").lowercased()
        let rules: [(pattern: String, kind: BrandLogoKind)] = [
            ("flux", .flux),
            ("bfl", .flux),
            ("black forest", .flux),
            ("blackforest", .flux),
            ("muse", .muse),
            ("gemma", .gemma),
            ("deepseek", .deepSeek),
        ]
        for rule in rules where id.range(of: rule.pattern, options: .regularExpression) != nil {
            return rule.kind
        }
        return source == "MLX" ? .gemma : .deepSeek
    }

    /// Convenience view factory matching the Web's `BrandIcon` components.
    @MainActor
    @ViewBuilder
    public func logoView(size: CGFloat, ink: Color) -> some View {
        switch self {
        case .muse: MuseLogoView(size: size)
        case .gemma: GemmaLogoView(size: size)
        case .deepSeek: DeepSeekLogoView(size: size)
        case .flux: FluxLogoView(size: size, color: ink)
        }
    }
}
