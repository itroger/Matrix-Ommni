import XCTest
import AgentCoreKit

final class FormLabelTests: XCTestCase {
    func testFormLabel() {
        let label = AttributedString(formLabel: "# **推荐** [详情](https://example.org)")
        XCTAssertEqual(String(label.characters), "# 推荐 详情")
        XCTAssertTrue(label.runs.allSatisfy { $0.link == nil })
        XCTAssertTrue(label.runs.contains { $0.inlinePresentationIntent?.contains(.stronglyEmphasized) == true })
    }
}
