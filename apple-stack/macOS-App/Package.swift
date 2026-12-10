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
        .plugin(
            name: "WebViewBundlePlugin",
            capability: .buildTool()
        ),
        .executableTarget(
            name: "MatrixAgentMac",
            dependencies: [
                .product(name: "AgentCoreKit", package: "AgentCoreKit")
            ],
            resources: [
                // WKWebView render bundle (built by
                // infra/scripts/build-webview-bundle.sh from
                // ts-stack/apps/webview). Served offline by
                // LocalAssetSchemeHandler under the app://local scheme.
                // NOTE: Resources/WebAssets is a pure build artifact
                // (git-ignored) — WebViewBundlePlugin regenerates it as a
                // prebuild command so it can never silently go stale.
                .copy("Resources/WebAssets"),
                // Brand logos (Gemma / DeepSeek / FLUX) as native vector
                // assets, so SwiftUI no longer parses SVG path data at runtime.
                .process("Resources/BrandLogos.xcassets")
            ],
            swiftSettings: [
                .swiftLanguageMode(.v6)
            ],
            plugins: [
                .plugin(name: "WebViewBundlePlugin")
            ]
        )
    ]
)
