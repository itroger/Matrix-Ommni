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
            swiftSettings: [
                .swiftLanguageMode(.v6)
            ]
        )
    ]
)
