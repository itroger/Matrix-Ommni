import XCTest
@testable import AgentCoreKit

@MainActor
final class ModelDefaultsTests: XCTestCase {
    func testModelDefaultsRouteBothModesToLocal() {
        XCTAssertEqual(ModelDefaults.modelTier, .local)
        XCTAssertEqual(ModelDefaults.modelTierByMode[.chat], .local)
        XCTAssertEqual(ModelDefaults.modelTierByMode[.code], .local)
    }

    func testStoreBootsBothModesWithLocalTier() {
        let store = OmniSessionStore(
            configuration: OmniServerConfiguration(
                baseURL: URL(string: "http://127.0.0.1:1")!,
                authToken: nil
            ),
            platform: .macos
        )

        XCTAssertEqual(store.modelTierByMode[.chat], .local)
        XCTAssertEqual(store.modelTierByMode[.code], .local)

        store.mode = .code
        XCTAssertEqual(store.currentModelTier, .local)

        store.modelTierByMode.removeValue(forKey: .code)
        XCTAssertEqual(store.currentModelTier, .local)
    }
}
