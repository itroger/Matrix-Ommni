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
        XCTAssertEqual(part.status, .running)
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

    func testMessageCompletedPrefersCanonicalContent() throws {
        let json = """
        {
          "eventId": "e-6b",
          "sessionId": "11111111-1111-4111-8111-111111111111",
          "timestamp": "2026-12-04T00:00:00.000Z",
          "type": "message.completed",
          "payload": {
            "messageId": "assistant-canonical",
            "engine": "mastra",
            "modelId": "gemma-4",
            "content": "canonical text",
            "parts": [
              {"kind": "text", "partId": "m:0", "text": "derived text"}
            ]
          }
        }
        """

        guard case let .messageCompleted(_, messageId, content, _, _, _, _, _, _, _, _)? =
            OmniSSEStream.decodeEvent(from: json) else {
            return XCTFail("message.completed should decode")
        }
        XCTAssertEqual(messageId, "assistant-canonical")
        XCTAssertEqual(content, "canonical text")
    }

    func testFormRequestedDecodesOpenCodeForm() throws {
        let json = """
        {
          "eventId": "e-9",
          "sessionId": "11111111-1111-4111-8111-111111111111",
          "timestamp": "2026-12-04T00:00:00.000Z",
          "type": "form.requested",
          "payload": {
            "form": {
              "id": "form-1",
              "sessionId": "11111111-1111-4111-8111-111111111111",
              "title": "页面设计方向",
              "fields": [
                {
                  "key": "goal",
                  "type": "select",
                  "title": "设计目标",
                  "description": "选择主要用途",
                  "required": true,
                  "options": [
                    {"value": "product", "label": "补齐现有产品功能", "description": "直接可落地"},
                    {"value": "portfolio", "label": "作品集"}
                  ]
                },
                {
                  "key": "multi",
                  "type": "multiselect",
                  "title": "页面方向",
                  "options": [
                    {"value": "a1", "label": "A1 观测仪表盘"},
                    {"value": "a4", "label": "A4 记忆中心"}
                  ]
                },
                {
                  "key": "agree",
                  "type": "boolean",
                  "default": false
                }
              ]
            }
          }
        }
        """

        guard case .formRequested(_, let form)? = OmniSSEStream.decodeEvent(from: json) else {
            return XCTFail("form.requested should decode to .formRequested")
        }
        XCTAssertEqual(form.id, "form-1")
        XCTAssertEqual(form.title, "页面设计方向")
        XCTAssertEqual(form.fields.count, 3)
        XCTAssertEqual(form.fields[0].key, "goal")
        XCTAssertEqual(form.fields[0].required, true)
        XCTAssertEqual(form.fields[0].options?.count, 2)
        XCTAssertEqual(form.fields[0].options?.first?.value, "product")
        XCTAssertEqual(form.fields[1].type, "multiselect")
        XCTAssertEqual(form.fields[2].default, .bool(false))
    }

    func testFormResolvedDecodesFormIdAndStatus() throws {
        let json = """
        {
          "eventId": "e-10",
          "sessionId": "11111111-1111-4111-8111-111111111111",
          "timestamp": "2026-12-04T00:00:00.000Z",
          "type": "form.resolved",
          "payload": {"formId": "form-1", "status": "answered"}
        }
        """

        guard case .formResolved(_, let formId, let status)? = OmniSSEStream.decodeEvent(from: json) else {
            return XCTFail("form.resolved should decode to .formResolved")
        }
        XCTAssertEqual(formId, "form-1")
        XCTAssertEqual(status, "answered")
    }

    func testTurnQueueEventsDecode() throws {
        let queuedJSON = """
        {
          "eventId": "e-11",
          "sessionId": "11111111-1111-4111-8111-111111111111",
          "timestamp": "2026-12-04T00:00:00.000Z",
          "type": "turn.queued",
          "payload": {
            "messageId": "assistant-9",
            "content": "queued question",
            "platform": "ios",
            "position": 2
          }
        }
        """

        guard case .turnQueued(_, let messageId, let content, let platform, let position)? =
            OmniSSEStream.decodeEvent(from: queuedJSON) else {
            return XCTFail("turn.queued should decode to .turnQueued")
        }
        XCTAssertEqual(messageId, "assistant-9")
        XCTAssertEqual(content, "queued question")
        XCTAssertEqual(platform, "ios")
        XCTAssertEqual(position, 2)

        let startedJSON = """
        {
          "eventId": "e-12",
          "sessionId": "11111111-1111-4111-8111-111111111111",
          "timestamp": "2026-12-04T00:00:00.000Z",
          "type": "turn.started",
          "payload": {"messageId": "assistant-9", "remaining": 1}
        }
        """

        guard case .turnStarted(_, let startedId, let remaining)? =
            OmniSSEStream.decodeEvent(from: startedJSON) else {
            return XCTFail("turn.started should decode to .turnStarted")
        }
        XCTAssertEqual(startedId, "assistant-9")
        XCTAssertEqual(remaining, 1)

        let clearedJSON = """
        {
          "eventId": "e-13",
          "sessionId": "11111111-1111-4111-8111-111111111111",
          "timestamp": "2026-12-04T00:00:00.000Z",
          "type": "turn.queue.cleared",
          "payload": {"droppedCount": 2}
        }
        """

        guard case .turnQueueCleared(_, let droppedCount)? =
            OmniSSEStream.decodeEvent(from: clearedJSON) else {
            return XCTFail("turn.queue.cleared should decode to .turnQueueCleared")
        }
        XCTAssertEqual(droppedCount, 2)

        let cancelledJSON = """
        {
          "eventId": "e-14",
          "sessionId": "11111111-1111-4111-8111-111111111111",
          "timestamp": "2026-12-04T00:00:00.000Z",
          "type": "turn.queue.cleared",
          "payload": {"droppedCount": 1, "messageId": "assistant-9", "remaining": 2}
        }
        """

        guard case .turnQueueCancelled(_, let cancelledId, let remaining)? =
            OmniSSEStream.decodeEvent(from: cancelledJSON) else {
            return XCTFail("targeted turn.queue.cleared should decode to .turnQueueCancelled")
        }
        XCTAssertEqual(cancelledId, "assistant-9")
        XCTAssertEqual(remaining, 2)
    }
}
