// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "MatrixAgentMac",
    platforms: [
        .macOS(.v15)
    ],
    products: [
        .executable(name: "MatrixAgentMac", targets: ["MatrixAgentMac"])
    ],
    dependencies: [
        .package(path: "../Packages/AgentCoreKit")
    ],
    targets: [
        .executableTarget(
            name: "MatrixAgentMac",
            dependencies: [
                .product(name: "AgentCoreKit", package: "AgentCoreKit")
            ],
            resources: [
                // WKWebView render bundle (built directly with Vite and
                // packaged by infra/scripts/build-webview-bundle.sh from
                // ts-stack/apps/webview). Served offline by
                // LocalAssetSchemeHandler under the app://local scheme.
                // NOTE: Resources/WebAssets is a pure build artifact
                // (git-ignored) — run build-webview-bundle.sh (or
                // package-macos-app.sh) before `swift build` / `swift run`.
                .copy("Resources/WebAssets"),
                // Brand logos (Muse / Gemma / DeepSeek / FLUX) as native vector
                // assets, so SwiftUI no longer parses SVG path data at runtime.
                .process("Resources/BrandLogos.xcassets")
            ],
            swiftSettings: [
                .swiftLanguageMode(.v6)
            ]
        )
    ]
)
