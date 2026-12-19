import XCTest
@testable import AgentCoreKit

final class ModelDisplayNameTests: XCTestCase {
    func testLocalModelLabels() {
        XCTAssertEqual(
            ModelDisplayName.local("mlx-community/Muse-Glimmer-1.5-30B-MLX-4bit"),
            "Muse Glimmer 1.5 30B"
        )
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

    func testCloudLabelsMatchWebModelDisplay() {
        // Mirrors CLOUD_MODEL_LABELS in
        // ts-stack/packages/shared-types/src/model-display.ts.
        XCTAssertEqual(ModelDisplayName.cloud("glm-5.3"), "GLM-5.3")
        XCTAssertEqual(ModelDisplayName.cloud("glm-5.3-air"), "GLM-5.3 Air")
        XCTAssertEqual(ModelDisplayName.cloud("glm-4.6"), "GLM-4.6")
        XCTAssertEqual(ModelDisplayName.cloud("glm-4.5"), "GLM-4.5")
    }

    func testUnknownCloudIdsAreHumanizedLikeWeb() {
        // `glm` segments render as "GLM" (not "Glm") like formatModelDisplayName.
        XCTAssertEqual(ModelDisplayName.cloud("glm-6.5-air"), "GLM 6.5 Air")
        XCTAssertEqual(ModelDisplayName.cloud("zai-org/glm-6"), "Zai Org GLM 6")
    }

    func testModelTierRawValuesStayStableForTheAPI() {
        XCTAssertEqual(ModelTier.local.rawValue, "local")
        XCTAssertEqual(ModelTier.cloudFast.rawValue, "cloud-fast")
    }
}
