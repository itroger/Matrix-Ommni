import SwiftUI

// Official brand logos for model sources, rendered from the same SVG path
// data as the Web workbench (`ts-stack/apps/web/src/components/icons.tsx`):
// - Gemma © Google (devicon `google-gemma-icon`, official blue gradient)
// - DeepSeek (simple-icons, official brand blue `#5786FE`)
// - FLUX © Black Forest Labs (official BFL mountain mark, monochrome)
//
// SwiftUI has no built-in SVG path-data support, so `BrandLogoShape` parses
// the raw path string (`d` attribute) with a compact parser covering the
// commands these logos use: M/m L/l H/h V/v C/c S/s Q/q T/t A/a Z/z.

public enum BrandLogoKind: Sendable {
    case gemma
    case deepSeek
    case flux

    var pathData: String {
        switch self {
        case .gemma: BrandLogo.gemmaPathData
        case .deepSeek: BrandLogo.deepSeekPathData
        case .flux: BrandLogo.fluxPathData
        }
    }
}

public enum BrandLogo {
    public static let gemmaPathData = "M12.34 5.953a8 8 0 0 1-.247-1.125V3.72a8.25 8.25 0 0 1 5.562 2.232H12.34zm-.69 0a8 8 0 0 0 .257-1.145V3.72a8.25 8.25 0 0 0-5.562 2.232h5.304zm-5.433.187h5.373a8 8 0 0 1-.267.696 8.4 8.4 0 0 1-1.76 2.65zm-.264-.187H2.977v.187h2.915a8.44 8.44 0 0 0-2.357 5.767H0v.186h3.535a8.44 8.44 0 0 0 2.357 5.767H2.977v.186h2.976v2.977h.187v-2.915a8.44 8.44 0 0 0 5.767 2.357V24h.186v-3.535a8.44 8.44 0 0 0 5.767-2.357v2.915h.186v-2.977h2.977v-.186h-2.915a8.44 8.44 0 0 0 2.357-5.767H24v-.186h-3.535a8.44 8.44 0 0 0-2.357-5.767h2.915v-.187h-2.977V2.977h-.186v2.915a8.44 8.44 0 0 0-5.767-2.357V0h-.186v3.535A8.44 8.44 0 0 0 6.14 5.892V2.977h-.187zm6.14 14.326a8.25 8.25 0 0 0 5.562-2.233H12.34a8 8 0 0 0-.247 1.126zm-.186-1.087a8 8 0 0 0-.258-1.146H6.345a8.25 8.25 0 0 0 5.562 2.233zm-8.186-7.285h1.107a8 8 0 0 0 1.125-.247V6.345a8.25 8.25 0 0 0-2.232 5.562m1.087.186H3.72a8.25 8.25 0 0 0 2.232 5.562v-5.304a8 8 0 0 0-1.145-.258zm15.47-.186a8.25 8.25 0 0 0-2.232-5.562v5.315q.551.162 1.126.247h1.107zm-1.086.186q-.585.087-1.146.258v5.304a8.25 8.25 0 0 0 2.233-5.562zm-1.332 5.69V12.41a8 8 0 0 0-.696.267 8.4 8.4 0 0 0-2.65 1.76zm0-6.18v-5.45l-.012-.013h-5.451q.114.353.26.696a8.7 8.7 0 0 0 1.819 2.688 8.7 8.7 0 0 0 2.688 1.82q.342.145.696.259M6.14 17.848V12.41q.353.117.696.267a8.4 8.4 0 0 1 2.688 1.799 8.4 8.4 0 0 1 1.799 2.688q.15.342.267.696H6.152zm0-6.245V6.326l3.29 3.29a8.7 8.7 0 0 1-2.594 1.728 8 8 0 0 1-.696.259m6.257 6.257h5.277l-3.29-3.29a8.7 8.7 0 0 0-1.728 2.594 8 8 0 0 0-.259.696m-2.347-7.81a9.4 9.4 0 0 1-2.88 1.96 9.1 9.1 0 0 1 2.88 1.94 9.1 9.1 0 0 1 1.94 2.88 9.4 9.4 0 0 1 1.96-2.88 9.1 9.1 0 0 1 2.88-1.94 9.4 9.4 0 0 1-2.88-1.96 9.4 9.4 0 0 1-1.96-2.88 9.1 9.1 0 0 1-1.94 2.88"
    public static let deepSeekPathData = "M23.748 4.651c-.254-.124-.364.113-.512.233-.051.04-.094.09-.137.137-.372.397-.806.657-1.373.626-.829-.046-1.537.214-2.163.848-.133-.782-.575-1.248-1.247-1.548-.352-.155-.708-.311-.955-.65-.172-.24-.219-.509-.305-.774-.055-.16-.11-.323-.293-.35-.2-.031-.278.136-.356.276-.313.572-.434 1.202-.422 1.84.027 1.436.633 2.58 1.838 3.393.137.094.172.187.129.323-.082.28-.18.553-.266.833-.055.179-.137.218-.328.14a5.5 5.5 0 0 1-1.737-1.179c-.857-.828-1.631-1.743-2.597-2.46a12 12 0 0 0-.689-.47c-.985-.957.13-1.743.387-1.836.27-.098.094-.433-.778-.428-.872.003-1.67.295-2.687.685a3 3 0 0 1-.465.136 9.6 9.6 0 0 0-2.883-.101c-1.885.21-3.39 1.1-4.497 2.622C.082 8.776-.231 10.854.152 13.02c.403 2.284 1.568 4.175 3.36 5.653 1.857 1.533 3.997 2.284 6.438 2.14 1.482-.085 3.132-.284 4.994-1.86.47.234.962.328 1.78.398.629.058 1.235-.031 1.705-.129.735-.155.684-.836.418-.961-2.155-1.004-1.682-.595-2.112-.926 1.095-1.295 2.768-3.598 3.284-6.733.05-.346.115-.834.108-1.114-.004-.171.035-.238.23-.257a4.2 4.2 0 0 0 1.545-.475c1.397-.763 1.96-2.016 2.093-3.517.02-.23-.004-.467-.247-.588M11.58 18.168c-2.088-1.642-3.101-2.183-3.52-2.16-.39.024-.32.472-.234.763.09.288.207.487.371.74.114.167.192.416-.113.603-.673.416-1.842-.14-1.897-.168-1.361-.801-2.5-1.86-3.301-3.306-.775-1.393-1.225-2.888-1.299-4.482-.02-.385.094-.522.477-.592a4.7 4.7 0 0 1 1.53-.038c2.131.311 3.946 1.264 5.467 2.774.868.86 1.525 1.887 2.202 2.89.72 1.066 1.494 2.082 2.48 2.915.348.291.626.513.892.677-.802.09-2.14.109-3.055-.615zm1.001-6.44a.306.306 0 0 1 .415-.287.3.3 0 0 1 .113.074.3.3 0 0 1 .086.214c0 .17-.136.307-.308.307a.303.303 0 0 1-.306-.307m3.11 1.596c-.2.081-.4.151-.591.16a1.25 1.25 0 0 1-.798-.254c-.274-.23-.47-.358-.551-.758a1.7 1.7 0 0 1 .015-.588c.07-.327-.007-.537-.238-.727-.188-.156-.426-.199-.689-.199a.6.6 0 0 1-.254-.078.253.253 0 0 1-.114-.358 1 1 0 0 1 .192-.21c.356-.202.767-.136 1.146.016.352.144.618.408 1.001.782.392.451.462.576.685.915.176.264.336.536.446.848.066.194-.02.353-.25.45"
    /// FLUX © Black Forest Labs — official mountain mark (monochrome, inherits
    /// currentColor in the source SVG). The source icon has two `<path>`
    /// elements; both `d` strings are concatenated since the parser handles
    /// multiple subpaths.
    public static let fluxPathData = "M0 20.683L12.01 2.5 24 20.683h-2.233L12.009 5.878 3.471 18.806h12.122l1.239 1.877H0zM8.069 16.724l2.073-3.115 2.074 3.115H8.069zM18.24 20.683l-5.668-8.707h2.177l5.686 8.707h-2.196zM19.74 11.676l2.13-3.19 2.13 3.19h-4.26z"
}

// MARK: - SVG path-data parser

enum SVGPathParser {
    /// Parses SVG `d`-attribute syntax into a `Path` in the source
    /// coordinate space (both logos use a 24×24 viewBox).
    static func parse(_ d: String) -> Path {
        var cursor = Cursor(d)
        var path = Path()
        var current = CGPoint.zero
        var subpathStart = CGPoint.zero
        var lastControl: CGPoint?

        while let raw = cursor.nextCommand() {
            var cmd = raw
            repeat {
                switch cmd {
                case "M", "m":
                    guard let x = cursor.number(), let y = cursor.number() else { return path }
                    let pt = cmd.isLowercase
                        ? CGPoint(x: current.x + x, y: current.y + y)
                        : CGPoint(x: x, y: y)
                    path.move(to: pt)
                    current = pt
                    subpathStart = pt
                    lastControl = nil
                    // Subsequent coordinate pairs are implicit LineTo.
                    cmd = cmd.isLowercase ? "l" : "L"

                case "L", "l":
                    guard let x = cursor.number(), let y = cursor.number() else { return path }
                    let pt = cmd.isLowercase
                        ? CGPoint(x: current.x + x, y: current.y + y)
                        : CGPoint(x: x, y: y)
                    path.addLine(to: pt)
                    current = pt
                    lastControl = nil

                case "H", "h":
                    guard let x = cursor.number() else { return path }
                    current.x = cmd.isLowercase ? current.x + x : x
                    path.addLine(to: current)
                    lastControl = nil

                case "V", "v":
                    guard let y = cursor.number() else { return path }
                    current.y = cmd.isLowercase ? current.y + y : y
                    path.addLine(to: current)
                    lastControl = nil

                case "C", "c":
                    guard let c1 = cursor.coordinate(relative: cmd.isLowercase, to: current),
                          let c2 = cursor.coordinate(relative: cmd.isLowercase, to: current),
                          let pt = cursor.coordinate(relative: cmd.isLowercase, to: current)
                    else { return path }
                    path.addCurve(to: pt, control1: c1, control2: c2)
                    lastControl = c2
                    current = pt

                case "S", "s":
                    guard let c2 = cursor.coordinate(relative: cmd.isLowercase, to: current),
                          let pt = cursor.coordinate(relative: cmd.isLowercase, to: current)
                    else { return path }
                    // Reflected previous control point (nil after non-curve).
                    let c1 = reflect(lastControl, around: current)
                    path.addCurve(to: pt, control1: c1, control2: c2)
                    lastControl = c2
                    current = pt

                case "Q", "q":
                    guard let c = cursor.coordinate(relative: cmd.isLowercase, to: current),
                          let pt = cursor.coordinate(relative: cmd.isLowercase, to: current)
                    else { return path }
                    path.addQuadCurve(to: pt, control: c)
                    lastControl = c
                    current = pt

                case "T", "t":
                    guard let pt = cursor.coordinate(relative: cmd.isLowercase, to: current) else { return path }
                    let c = reflect(lastControl, around: current)
                    path.addQuadCurve(to: pt, control: c)
                    lastControl = c
                    current = pt

                case "A", "a":
                    guard let rx = cursor.number(),
                          let ry = cursor.number(),
                          let rotation = cursor.number(),
                          let largeArc = cursor.flag(),
                          let sweep = cursor.flag(),
                          let pt = cursor.coordinate(relative: cmd.isLowercase, to: current)
                    else { return path }
                    current = addArc(
                        to: &path, from: current, to: pt,
                        rx: rx, ry: ry, rotation: rotation,
                        largeArc: largeArc == 1, sweep: sweep == 1
                    )
                    lastControl = nil

                case "Z", "z":
                    path.closeSubpath()
                    current = subpathStart
                    lastControl = nil

                default:
                    return path
                }

                // Coordinate sets may repeat without restating the command
                // (including arcs, e.g. Gemma's `a8 8 0 0 1-.267.696 8.4 8.4 ...`).
            } while !cursor.isAtCommandBoundary || cursor.hasMoreNumbers
        }
        return path
    }

    private static func reflect(_ control: CGPoint?, around point: CGPoint) -> CGPoint {
        guard let control else { return point }
        return CGPoint(x: 2 * point.x - control.x, y: 2 * point.y - control.y)
    }

    /// Both bundled logos only use circular arcs (`rx == ry`, no rotation),
    /// so the endpoint→center conversion reduces to the circle form. The SVG
    /// spec additionally scales the radius up when the endpoints are farther
    /// apart than the diameter — mirrored here.
    private static func addArc(
        to path: inout Path,
        from start: CGPoint,
        to end: CGPoint,
        rx: Double,
        ry: Double,
        rotation: Double,
        largeArc: Bool,
        sweep: Bool
    ) -> CGPoint {
        let dx = (end.x - start.x) / 2
        let dy = (end.y - start.y) / 2
        let distance = (dx * dx + dy * dy).squareRoot()
        guard distance > 0 else { return end }

        // Unsupported in the bundled assets — degrade to a straight line.
        guard abs(rx - ry) < 0.001, abs(rotation.truncatingRemainder(dividingBy: 180)) < 0.001 else {
            path.addLine(to: end)
            return end
        }
        var radius = max(rx, ry)
        radius = max(radius, distance)

        let h = (max(0, radius * radius - distance * distance)).squareRoot()
        let sign: Double = (largeArc != sweep) ? 1 : -1
        let center = CGPoint(
            x: (start.x + end.x) / 2 - sign * h * dy / distance,
            y: (start.y + end.y) / 2 + sign * h * dx / distance
        )

        let startAngle = atan2(start.y - center.y, start.x - center.x)
        var delta = atan2(end.y - center.y, end.x - center.x) - startAngle
        if largeArc {
            if sweep, delta < .pi { delta += 2 * .pi }
            if !sweep, delta > -.pi { delta -= 2 * .pi }
        } else {
            if sweep, delta > .pi { delta -= 2 * .pi }
            if !sweep, delta < -.pi { delta += 2 * .pi }
        }

        path.addArc(
            center: center,
            radius: radius,
            startAngle: .radians(startAngle),
            endAngle: .radians(startAngle + delta),
            clockwise: !sweep
        )
        return end
    }
}

private extension Character {
    var isLowercase: Bool { self >= "a" && self <= "z" }
    var isArc: Bool { self == "A" || self == "a" }
}

private struct Cursor {
    private let chars: [Character]
    private var i = 0

    init(_ s: String) { chars = Array(s) }

    var isAtCommandBoundary: Bool {
        var j = i
        while j < chars.count, chars[j] == " " || chars[j] == "," || chars[j] == "\n" || chars[j] == "\t" { j += 1 }
        return j >= chars.count || chars[j].isLetter
    }

    var hasMoreNumbers: Bool {
        var j = i
        while j < chars.count, chars[j] == " " || chars[j] == "," || chars[j] == "\n" || chars[j] == "\t" { j += 1 }
        return j < chars.count && (chars[j].isNumber || chars[j] == "." || chars[j] == "-" || chars[j] == "+")
    }

    mutating func nextCommand() -> Character? {
        skipSeparators()
        guard i < chars.count, chars[i].isLetter else { return nil }
        let c = chars[i]
        i += 1
        return c
    }

    mutating func number() -> Double? {
        skipSeparators()
        var s = ""
        if i < chars.count, chars[i] == "+" || chars[i] == "-" {
            s.append(chars[i])
            i += 1
        }
        var seenDot = false
        while i < chars.count {
            let c = chars[i]
            if c.isNumber {
                s.append(c)
                i += 1
            } else if c == ".", !seenDot {
                seenDot = true
                s.append(c)
                i += 1
            } else {
                break
            }
        }
        return Double(s)
    }

    /// Single 0/1 arc flag — may be packed without separators
    /// (e.g. `a.306.306 0 0 1.415-.287`).
    mutating func flag() -> Int? {
        skipSeparators()
        guard i < chars.count, chars[i] == "0" || chars[i] == "1" else { return nil }
        let v = chars[i].wholeNumberValue!
        i += 1
        return v
    }

    mutating func coordinate(relative: Bool, to origin: CGPoint) -> CGPoint? {
        guard let x = number(), let y = number() else { return nil }
        return relative ? CGPoint(x: origin.x + x, y: origin.y + y) : CGPoint(x: x, y: y)
    }

    private mutating func skipSeparators() {
        while i < chars.count, chars[i] == " " || chars[i] == "," || chars[i] == "\n" || chars[i] == "\t" {
            i += 1
        }
    }
}

// MARK: - SwiftUI views

/// Draws a brand logo scaled into `rect`, mapping the 24×24 icon viewBox
/// onto the shape's bounds.
public struct BrandLogoShape: Shape {
    public let kind: BrandLogoKind

    public init(kind: BrandLogoKind) { self.kind = kind }

    public func path(in rect: CGRect) -> Path {
        let parsed = SVGPathParser.parse(kind.pathData)
        let sx = rect.width / 24
        let sy = rect.height / 24
        let transform = CGAffineTransform(translationX: rect.minX, y: rect.minY)
            .scaledBy(x: sx, y: sy)
        return parsed.applying(transform)
    }
}

/// Gemma © Google — official blue gradient logo
/// (`#446EFF → #2E96FF → #B1C5FF`, bottom-left to top-right).
public struct GemmaLogoView: View {
    var size: CGFloat = 14

    public init(size: CGFloat = 14) { self.size = size }

    public var body: some View {
        // The official Gemma mark relies on even-odd filling for its
        // interior cutouts (`fill-rule="evenodd"` in the source SVG).
        BrandLogoShape(kind: .gemma)
            .fill(
                LinearGradient(
                    stops: [
                        .init(color: Color(red: 0x44 / 255, green: 0x6E / 255, blue: 0xFF / 255), location: 0),
                        .init(color: Color(red: 0x2E / 255, green: 0x96 / 255, blue: 0xFF / 255), location: 0.36661),
                        .init(color: Color(red: 0xB1 / 255, green: 0xC5 / 255, blue: 0xFF / 255), location: 0.83221),
                    ],
                    startPoint: UnitPoint(x: 0.24419, y: 0.75581),
                    endPoint: UnitPoint(x: 0.75194, y: 0.25194)
                ),
                style: FillStyle(eoFill: true)
            )
            .frame(width: size, height: size)
    }
}

/// DeepSeek — official whale mark in brand blue `#5786FE`.
public struct DeepSeekLogoView: View {
    var size: CGFloat = 14

    public init(size: CGFloat = 14) { self.size = size }

    public var body: some View {
        BrandLogoShape(kind: .deepSeek)
            .fill(Color(red: 0x57 / 255, green: 0x86 / 255, blue: 0xFE / 255))
            .frame(width: size, height: size)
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
        BrandLogoShape(kind: .flux)
            .fill(color)
            .frame(width: size, height: size)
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
        case .gemma: GemmaLogoView(size: size)
        case .deepSeek: DeepSeekLogoView(size: size)
        case .flux: FluxLogoView(size: size, color: ink)
        }
    }
}
