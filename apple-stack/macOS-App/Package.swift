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
                // WKWebView render bundle (built by
                // infra/scripts/build-webview-bundle.sh from
                // ts-stack/apps/webview). Served offline by
                // LocalAssetSchemeHandler under the app://local scheme.
                .copy("Resources/WebAssets")
            ],
            swiftSettings: [
                .swiftLanguageMode(.v6)
            ]
        )
    ]
)
