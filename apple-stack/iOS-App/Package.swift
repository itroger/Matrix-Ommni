// swift-tools-version: 6.0
import PackageDescription

// Compile-check home for the iOS app + Live Activity widget extension
// sources. The final .app / .appex bundles (with the widget extension
// embedded via an Xcode "Widget Extension" target) are generated from
// `project.yml` with XcodeGen — see README.md. SPM alone cannot produce
// app or appex bundles.
let package = Package(
    name: "MatrixAgentIOS",
    platforms: [
        .iOS(.v18)
    ],
    products: [
        .executable(name: "MatrixAgentIOS", targets: ["MatrixAgentIOS"])
    ],
    dependencies: [
        .package(path: "../Packages/AgentCoreKit")
    ],
    targets: [
        .target(
            name: "MatrixActivityShared",
            dependencies: [
                .product(name: "AgentCoreKit", package: "AgentCoreKit")
            ],
            swiftSettings: [
                .swiftLanguageMode(.v6)
            ]
        ),
        .executableTarget(
            name: "MatrixAgentIOS",
            dependencies: [
                .product(name: "AgentCoreKit", package: "AgentCoreKit"),
                .target(name: "MatrixActivityShared")
            ],
            swiftSettings: [
                .swiftLanguageMode(.v6)
            ]
        ),
        .target(
            name: "MatrixLiveActivityWidget",
            dependencies: [
                .product(name: "AgentCoreKit", package: "AgentCoreKit"),
                .target(name: "MatrixActivityShared")
            ],
            swiftSettings: [
                .swiftLanguageMode(.v6)
            ]
        )
    ]
)
