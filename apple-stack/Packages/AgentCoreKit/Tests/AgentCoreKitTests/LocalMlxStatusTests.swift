import XCTest
@testable import AgentCoreKit

final class LocalMlxStatusTests: XCTestCase {
    private let muse = "mlx-community/Muse-Glimmer-1.5-30B-MLX-4bit"
    private let gemma = "mlx-community/gemma-4-12B-it-8bit"

    private func makeServices(
        localOk: Bool,
        vlmOk: Bool?,
        registry: [OmniModelRegistryEntry]? = nil
    ) -> OmniHealthStatus.Services {
        OmniHealthStatus.Services(
            postgres: .init(ok: true),
            mlxLocal: .init(ok: localOk),
            mlxVlm: vlmOk.map { .init(ok: $0) },
            opencodeV2: .init(ok: true),
            mlxQueue: .init(
                running: false,
                activeLabel: nil,
                pendingCount: 0,
                completedCount: 0
            ),
            sseConnections: 0,
            mcpToolsCount: 0
        )
    }

    func testVlmOnlyHealthMarksMlxOnlineAndRoutesModelsByChannel() {
        let services = OmniHealthStatus.Services(
            postgres: .init(ok: true),
            mlxLocal: .init(ok: false),
            mlxVlm: .init(ok: true),
            opencodeV2: .init(ok: true),
            modelRegistry: [
                OmniModelRegistryEntry(
                    kind: "vlm",
                    modelId: "org/custom-vlm",
                    endpoint: "http://127.0.0.1:8083/v1",
                    downloadStatus: "downloaded",
                    runtimeStatus: "unloaded",
                    switchPolicy: "exclusive",
                    capabilities: ["chat"]
                )
            ],
            mlxQueue: .init(
                running: false,
                activeLabel: nil,
                pendingCount: 0,
                completedCount: 0
            ),
            sseConnections: 0,
            mcpToolsCount: 0
        )

        XCTAssertTrue(services.isMlxReady)
        XCTAssertEqual(services.mlxChannelLabel, "VLM")
        XCTAssertTrue(services.isLocalMlxModelReady(muse))
        XCTAssertFalse(services.isLocalMlxModelReady(gemma))
        XCTAssertTrue(services.isLocalMlxModelReady("org/custom-vlm"))
    }

    func testTextOnlyHealthDoesNotMarkVlmModelsReady() {
        let services = makeServices(localOk: true, vlmOk: false)
        XCTAssertTrue(services.isMlxReady)
        XCTAssertEqual(services.mlxChannelLabel, "text")
        XCTAssertFalse(services.isLocalMlxModelReady(muse))
        XCTAssertTrue(services.isLocalMlxModelReady(gemma))
    }

    func testNoChannelsReadyShowsStandbyState() {
        let services = makeServices(localOk: false, vlmOk: nil)
        XCTAssertFalse(services.isMlxReady)
        XCTAssertEqual(services.mlxChannelLabel, "none")
        XCTAssertFalse(services.isLocalMlxModelReady(muse))
        XCTAssertFalse(services.isLocalMlxModelReady(gemma))
    }
}
