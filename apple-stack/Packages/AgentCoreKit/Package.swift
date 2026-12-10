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
    targets: [
        .target(
            name: "AgentCoreKit",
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
