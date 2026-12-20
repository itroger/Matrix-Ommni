import Foundation
import XCTest
@testable import AgentCoreKit

/// Verifies that Swift's `OmniSessionStore` + `OmniSSEStream.decodeEvent` produce
/// semantically identical final transcript states as Web and CLI for the exact
/// same canonical fixture in `contracts/fixtures/sse-turn-lifecycle.json`.
@MainActor
final class CrossPlatformSSEFixtureTests: XCTestCase {
    private struct FixtureFile: Decodable {
        let sessionId: String
        let scenarios: [Scenario]
    }

    private struct Scenario: Decodable {
        let name: String
        let events: [JSONValue]
        let expected: ExpectedState
    }

    private struct ExpectedState: Decodable {
        let assistantId: String
        let assistantContent: String?
        let assistantReasoning: String?
        let toolName: String?
        let toolStatus: String?
        let pendingApprovalsCount: Int?
        let pendingTurns: Int?
        let isRunning: Bool
        let assistantStreaming: Bool
        let assistantInterrupted: Bool?
        let errorMessage: String?
    }

    private func loadFixture() throws -> FixtureFile {
        // Resolve repo root from this test file:
        // apple-stack/Packages/AgentCoreKit/Tests/AgentCoreKitTests/CrossPlatformSSEFixtureTests.swift
        let testFileURL = URL(fileURLWithPath: #filePath)
        let repoRoot = testFileURL
            .deletingLastPathComponent() // AgentCoreKitTests
            .deletingLastPathComponent() // Tests
            .deletingLastPathComponent() // AgentCoreKit
            .deletingLastPathComponent() // Packages
            .deletingLastPathComponent() // apple-stack
            .deletingLastPathComponent() // Matrix-Agent
        let fixtureURL = repoRoot.appendingPathComponent("contracts/fixtures/sse-turn-lifecycle.json")
        let data = try Data(contentsOf: fixtureURL)
        return try JSONDecoder().decode(FixtureFile.self, from: data)
    }

    func testCanonicalSSELifecycleScenariosMatchWebAndCLI() throws {
        let fixture = try loadFixture()
        let encoder = JSONEncoder()

        for scenario in fixture.scenarios {
            let store = OmniSessionStore(
                configuration: OmniServerConfiguration(baseURL: URL(string: "http://127.0.0.1:3000")!),
                platform: .macos
            )
            let session = Session(
                id: fixture.sessionId,
                mode: .code,
                title: "Fixture Session",
                workspacePath: nil,
                mastraThreadId: fixture.sessionId,
                opencodeSessionId: nil,
                modelTier: .local,
                createdAt: "2026-12-16T00:00:00.000Z",
                updatedAt: "2026-12-16T00:00:00.000Z"
            )
            store.adoptSession(session)

            for rawEvent in scenario.events {
                let rawData = try encoder.encode(rawEvent)
                guard let rawJSON = String(data: rawData, encoding: .utf8) else {
                    return XCTFail("[\(scenario.name)] failed to encode fixture event to UTF-8")
                }
                guard let decoded = OmniSSEStream.decodeEvent(from: rawJSON) else {
                    return XCTFail("[\(scenario.name)] OmniSSEStream.decodeEvent returned nil for \(rawJSON)")
                }
                store.handle(decoded)
            }

            guard let assistant = store.transcript.first(where: { $0.id == scenario.expected.assistantId }) else {
                return XCTFail("[\(scenario.name)] expected assistant entry \(scenario.expected.assistantId)")
            }

            XCTAssertEqual(assistant.streaming, scenario.expected.assistantStreaming, "[\(scenario.name)] streaming mismatch")
            XCTAssertEqual(store.isRunning, scenario.expected.isRunning, "[\(scenario.name)] isRunning mismatch")

            if let expectedContent = scenario.expected.assistantContent {
                XCTAssertEqual(assistant.content, expectedContent, "[\(scenario.name)] content mismatch")
            }
            if let expectedReasoning = scenario.expected.assistantReasoning {
                XCTAssertEqual(assistant.reasoning, expectedReasoning, "[\(scenario.name)] reasoning mismatch")
            }
            if let expectedToolName = scenario.expected.toolName {
                XCTAssertEqual(assistant.tools.first?.toolName, expectedToolName, "[\(scenario.name)] toolName mismatch")
                XCTAssertEqual(assistant.tools.first?.status.rawValue, scenario.expected.toolStatus, "[\(scenario.name)] toolStatus mismatch")
            }
            if let expectedApprovals = scenario.expected.pendingApprovalsCount {
                XCTAssertEqual(store.pendingApprovals.count, expectedApprovals, "[\(scenario.name)] pendingApprovals mismatch")
            }
            if let expectedPendingTurns = scenario.expected.pendingTurns {
                XCTAssertEqual(store.pendingTurns, expectedPendingTurns, "[\(scenario.name)] pendingTurns mismatch")
            }
            if let expectedInterrupted = scenario.expected.assistantInterrupted {
                XCTAssertEqual(assistant.interrupted, expectedInterrupted, "[\(scenario.name)] interrupted mismatch")
            }
            if let expectedError = scenario.expected.errorMessage {
                XCTAssertEqual(assistant.error, expectedError, "[\(scenario.name)] error mismatch")
            }
        }
    }
}
