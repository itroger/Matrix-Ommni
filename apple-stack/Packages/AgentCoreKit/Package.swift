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
        // Spec-compliant SSE parsing over `URLSession.AsyncBytes` (line
        // framing, CR/LF/CRLF, multi-line data, comments, reconnect ids).
        .package(url: "https://github.com/mattt/EventSource.git", from: "1.4.0"),
        // REST client generated at build time from openapi.json.
        .package(url: "https://github.com/apple/swift-openapi-generator", from: "1.9.0"),
        .package(url: "https://github.com/apple/swift-openapi-runtime", from: "1.9.0"),
        .package(url: "https://github.com/apple/swift-openapi-urlsession", from: "1.4.0")
    ],
    targets: [
        .target(
            name: "AgentCoreKit",
            dependencies: [
                .product(name: "EventSource", package: "EventSource"),
                .product(name: "OpenAPIRuntime", package: "swift-openapi-runtime"),
                .product(name: "OpenAPIURLSession", package: "swift-openapi-urlsession")
            ],
            swiftSettings: [
                // Swift 6 strict concurrency: all models are Sendable; UI
                // state stays isolated to @MainActor.
                .swiftLanguageMode(.v6),
                .enableUpcomingFeature("StrictConcurrency")
            ],
            plugins: [
                .plugin(name: "OpenAPIGenerator", package: "swift-openapi-generator")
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
