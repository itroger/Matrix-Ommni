// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "AgentCoreKit",
    platforms: [
        .macOS(.v15),
        .iOS(.v18)
    ],
    products: [
        .library(
            name: "AgentCoreKit",
            targets: ["AgentCoreKit"]
        )
    ],
    dependencies: [
        // Apple's official GitHub-Flavored Markdown AST parser (cmark-gfm).
        .package(url: "https://github.com/apple/swift-markdown", from: "0.5.0"),
        // Pure-Swift syntax highlighter for native code blocks (no WebView).
        .package(url: "https://github.com/JohnSundell/Splash", from: "0.16.0")
    ],
    targets: [
        .target(
            name: "AgentCoreKit",
            dependencies: [
                .product(name: "Markdown", package: "swift-markdown"),
                .product(name: "Splash", package: "Splash")
            ],
            swiftSettings: [
                // Swift 6 strict concurrency: all models are Sendable; UI
                // state stays isolated to @MainActor.
                .swiftLanguageMode(.v6),
                .enableUpcomingFeature("StrictConcurrency")
            ]
        ),
        .testTarget(
            name: "AgentCoreKitTests",
            dependencies: ["AgentCoreKit"],
            swiftSettings: [
                .swiftLanguageMode(.v6)
            ]
        )
    ]
)
