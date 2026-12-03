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

    func testMessagePartToolDecodes() throws {
        let json = """
        {
          "eventId": "e-5",
          "sessionId": "11111111-1111-4111-8111-111111111111",
          "timestamp": "2026-12-04T00:00:00.000Z",
          "type": "message.part.started",
          "payload": {
            "messageId": "assistant-1",
            "part": {
              "kind": "tool",
              "partId": "call-1",
              "callId": "call-1",
              "toolName": "read_file",
              "args": {"path": "README.md", "maxFiles": 10},
              "status": "running",
              "startedAt": "2026-12-04T00:00:00Z"
            }
          }
        }
        """

        guard case .messagePartStarted(_, let messageId, let part)? = OmniSSEStream.decodeEvent(from: json) else {
            return XCTFail("message.part.started should decode")
        }
        XCTAssertEqual(messageId, "assistant-1")
        XCTAssertEqual(part.kind, .tool)
        XCTAssertEqual(part.toolName, "read_file")
        XCTAssertEqual(part.status, "running")
    }

    func testMessageCompletedDecodesAuthoritativeParts() throws {
        let json = """
        {
          "eventId": "e-6",
          "sessionId": "11111111-1111-4111-8111-111111111111",
          "timestamp": "2026-12-04T00:00:00.000Z",
          "type": "message.completed",
          "payload": {
            "messageId": "assistant-1",
            "content": "done",
            "engine": "opencode",
            "modelId": "deepseek/test",
            "reasoning": "thought",
            "finish": "stop",
            "interrupted": false,
            "parts": [
              {"kind": "reasoning", "partId": "m:0", "text": "thought"},
              {"kind": "tool", "partId": "call-1", "callId": "call-1", "toolName": "read", "args": {"path": "README.md"}, "status": "success", "startedAt": "2026-12-04T00:00:00Z"},
              {"kind": "text", "partId": "m:2", "text": "done"}
            ]
          }
        }
        """

        guard case let .messageCompleted(_, messageId, content, _, _, _, reasoning, parts, finish, errorMessage, interrupted)? =
            OmniSSEStream.decodeEvent(from: json) else {
            return XCTFail("message.completed should decode")
        }
        XCTAssertEqual(messageId, "assistant-1")
        XCTAssertEqual(content, "done")
        XCTAssertEqual(reasoning, "thought")
        XCTAssertEqual(parts?.map(\.kind), [.reasoning, .tool, .text])
        XCTAssertEqual(parts?.first(where: { $0.kind == .tool })?.toolName, "read")
        XCTAssertEqual(finish, "stop")
        XCTAssertNil(errorMessage)
        XCTAssertEqual(interrupted, false)
    }
}
