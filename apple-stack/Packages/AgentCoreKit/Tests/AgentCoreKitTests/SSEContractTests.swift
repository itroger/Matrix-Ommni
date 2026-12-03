import XCTest
@testable import AgentCoreKit

final class SSEContractTests: XCTestCase {
    private let approvalRequestJSON = """
    {
      "id": "22222222-2222-4222-8222-222222222222",
      "sessionId": "11111111-1111-4111-8111-111111111111",
      "engine": "opencode",
      "toolName": "write_file",
      "riskLevel": "medium",
      "summary": "Create file: README.md",
      "payload": {"path": "README.md"},
      "status": "pending",
      "decidedByPlatform": null,
      "reason": null,
      "expiresAt": null,
      "createdAt": "2026-12-04T00:00:00.000Z",
      "decidedAt": null
    }
    """

    func testApprovalRequestedDecodesServerEventName() throws {
        let json = """
        {
          "eventId": "e-1",
          "sessionId": "11111111-1111-4111-8111-111111111111",
          "timestamp": "2026-12-04T00:00:00.000Z",
          "type": "approval.requested",
          "payload": {"request": \(approvalRequestJSON)}
        }
        """

        guard case .approvalRequired(_, let request)? = OmniSSEStream.decodeEvent(from: json) else {
            return XCTFail("approval.requested should decode to .approvalRequired")
        }
        XCTAssertEqual(request.id, "22222222-2222-4222-8222-222222222222")
        XCTAssertEqual(request.toolName, "write_file")
        XCTAssertEqual(request.status, .pending)
    }

    func testLegacyApprovalRequiredEventNameStillDecodes() throws {
        let json = """
        {
          "eventId": "e-2",
          "sessionId": "11111111-1111-4111-8111-111111111111",
          "timestamp": "2026-12-04T00:00:00.000Z",
          "type": "approval.required",
          "payload": {"request": \(approvalRequestJSON)}
        }
        """

        guard case .approvalRequired? = OmniSSEStream.decodeEvent(from: json) else {
            return XCTFail("legacy approval.required should still decode")
        }
    }

    func testApprovalResolvedDecodesRequestPayload() throws {
        let json = """
        {
          "eventId": "e-3",
          "sessionId": "11111111-1111-4111-8111-111111111111",
          "timestamp": "2026-12-04T00:00:00.000Z",
          "type": "approval.resolved",
          "payload": {
            "request": {
              "id": "22222222-2222-4222-8222-222222222222",
              "sessionId": "11111111-1111-4111-8111-111111111111",
              "engine": "opencode",
              "toolName": "write_file",
              "riskLevel": "medium",
              "summary": "Create file: README.md",
              "payload": {"path": "README.md"},
              "status": "approved",
              "decidedByPlatform": "ios",
              "reason": null,
              "expiresAt": null,
              "createdAt": "2026-12-04T00:00:00.000Z",
              "decidedAt": "2026-12-04T00:00:01.000Z"
            }
          }
        }
        """

        guard case .approvalResolved(_, let approvalId, let status)? = OmniSSEStream.decodeEvent(from: json) else {
            return XCTFail("approval.resolved should decode the { request } payload")
        }
        XCTAssertEqual(approvalId, "22222222-2222-4222-8222-222222222222")
        XCTAssertEqual(status, .approved)
    }

    func testApprovalResolvedSupportsLegacyPayload() throws {
        let json = """
        {
          "eventId": "e-4",
          "sessionId": "11111111-1111-4111-8111-111111111111",
          "timestamp": "2026-12-04T00:00:00.000Z",
          "type": "approval.resolved",
          "payload": {
            "approvalId": "22222222-2222-4222-8222-222222222222",
            "status": "denied"
          }
        }
        """

        guard case .approvalResolved(_, let approvalId, let status)? = OmniSSEStream.decodeEvent(from: json) else {
            return XCTFail("legacy approval.resolved payload should still decode")
        }
        XCTAssertEqual(approvalId, "22222222-2222-4222-8222-222222222222")
        XCTAssertEqual(status, .denied)
    }

    func testToolCallArgsAreSummarized() throws {
        let json = """
        {
          "eventId": "e-5",
          "sessionId": "11111111-1111-4111-8111-111111111111",
          "timestamp": "2026-12-04T00:00:00.000Z",
          "type": "tool.call",
          "payload": {
            "callId": "call-1",
            "engine": "opencode",
            "toolName": "read_file",
            "args": {"path": "README.md", "maxFiles": 10}
          }
        }
        """

        guard case .toolCall(_, _, _, let toolName, let argsSummary)? = OmniSSEStream.decodeEvent(from: json) else {
            return XCTFail("tool.call should decode")
        }
        XCTAssertEqual(toolName, "read_file")
        XCTAssertTrue(argsSummary.contains("path=\"README.md\""), "unexpected summary: \(argsSummary)")
        XCTAssertTrue(argsSummary.contains("maxFiles=10"), "unexpected summary: \(argsSummary)")
    }
}
