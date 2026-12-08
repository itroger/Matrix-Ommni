import XCTest
@testable import AgentCoreKit

final class ModelDisplayNameTests: XCTestCase {
    func testLocalModelLabels() {
        XCTAssertEqual(
            ModelDisplayName.local("mlx-community/gemma-4-26b-a4b-it-4bit"),
            "Gemma 4 26B A4B"
        )
        XCTAssertEqual(
            ModelDisplayName.local("mlx-community/gemma-4-12B-it-8bit"),
            "Gemma 4 12B"
        )
        XCTAssertEqual(
            ModelDisplayName.local("mlx-community/gemma-4-e4b-it-OptiQ-4bit"),
            "Gemma 4 E4B OptiQ"
        )
        XCTAssertEqual(ModelDisplayName.local("org/custom-model"), "Custom Model")
        XCTAssertEqual(ModelDisplayName.local(nil), "Local MLX")
        XCTAssertEqual(ModelDisplayName.local("   "), "Local MLX")
    }

    func testCloudLabels() {
        XCTAssertEqual(ModelDisplayName.cloud("deepseek-flash"), "DeepSeek V4.1 Flash")
        XCTAssertEqual(ModelDisplayName.cloud("deepseek-chat"), "DeepSeek Chat")
        XCTAssertEqual(
            ModelDisplayName.cloud("deepseek/deepseek-v4.1-flash-1017"),
            "DeepSeek V4.1 Flash 1017"
        )
        XCTAssertEqual(ModelDisplayName.cloud(nil), "DeepSeek")
    }

    func testModelTierRawValuesStayStableForTheAPI() {
        XCTAssertEqual(ModelTier.local.rawValue, "local")
        XCTAssertEqual(ModelTier.cloudFast.rawValue, "cloud-fast")
        XCTAssertEqual(ModelTier.cloudReasoning.rawValue, "cloud-reasoning")
    }
}
