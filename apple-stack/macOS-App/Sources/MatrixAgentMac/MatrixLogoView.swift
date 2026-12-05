import SwiftUI

public struct MatrixLogoView: View {
    public let size: CGFloat
    public let ink: Color
    public let accent: Color

    public init(
        size: CGFloat = 20,
        ink: Color = .primary,
        accent: Color = Color(hex: 0xD97757)
    ) {
        self.size = size
        self.ink = ink
        self.accent = accent
    }

    public var body: some View {
        Canvas { ctx, canvasSize in
            let scale = min(canvasSize.width, canvasSize.height) / 120.0
            let inkShading = GraphicsContext.Shading.color(ink)
            let accentShading = GraphicsContext.Shading.color(accent)

            var leftBracket = Path()
            leftBracket.addRoundedRect(
                in: CGRect(x: 18 * scale, y: 20 * scale, width: 12 * scale, height: 80 * scale),
                cornerSize: CGSize(width: 4 * scale, height: 4 * scale)
            )
            leftBracket.addRect(CGRect(x: 24 * scale, y: 20 * scale, width: 18 * scale, height: 12 * scale))
            leftBracket.addRect(CGRect(x: 24 * scale, y: 88 * scale, width: 18 * scale, height: 12 * scale))
            ctx.fill(leftBracket, with: inkShading)

            var rightBracket = Path()
            rightBracket.addRoundedRect(
                in: CGRect(x: 90 * scale, y: 20 * scale, width: 12 * scale, height: 80 * scale),
                cornerSize: CGSize(width: 4 * scale, height: 4 * scale)
            )
            rightBracket.addRect(CGRect(x: 78 * scale, y: 20 * scale, width: 18 * scale, height: 12 * scale))
            rightBracket.addRect(CGRect(x: 78 * scale, y: 88 * scale, width: 18 * scale, height: 12 * scale))
            ctx.fill(rightBracket, with: inkShading)

            let r = CGSize(width: 3 * scale, height: 3 * scale)
            ctx.fill(Path(roundedRect: CGRect(x: 42 * scale, y: 42 * scale, width: 15 * scale, height: 15 * scale), cornerSize: r), with: inkShading)
            ctx.fill(Path(roundedRect: CGRect(x: 63 * scale, y: 42 * scale, width: 15 * scale, height: 15 * scale), cornerSize: r), with: accentShading)
            ctx.fill(Path(roundedRect: CGRect(x: 42 * scale, y: 63 * scale, width: 15 * scale, height: 15 * scale), cornerSize: r), with: inkShading)
            ctx.fill(Path(roundedRect: CGRect(x: 63 * scale, y: 63 * scale, width: 15 * scale, height: 15 * scale), cornerSize: r), with: inkShading)
        }
        .frame(width: size, height: size)
    }
}
