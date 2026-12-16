import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { OmniSSEEventSchema } from "@matrix-agent/shared-types";
import {
  type OmniStreamState,
  reasoningFromParts,
  reduceOmniEvent,
  toolsFromParts,
} from "../src/index.ts";

interface FixtureScenario {
  name: string;
  events: unknown[];
  expected: {
    assistantId: string;
    assistantContent?: string;
    assistantReasoning?: string;
    toolName?: string;
    toolStatus?: string;
    pendingApprovalsCount?: number;
    pendingTurns?: number;
    isRunning: boolean;
    assistantStreaming: boolean;
    assistantInterrupted?: boolean;
    errorMessage?: string;
  };
}

const FIXTURE_PATH = resolve(
  import.meta.dir,
  "../../../../contracts/fixtures/sse-turn-lifecycle.json",
);
const fixture = JSON.parse(readFileSync(FIXTURE_PATH, "utf8")) as {
  sessionId: string;
  scenarios: FixtureScenario[];
};

describe("Cross-platform SSE protocol fixture (Web & CLI shared reducer)", () => {
  for (const scenario of fixture.scenarios) {
    test(`reduces scenario "${scenario.name}" consistently`, () => {
      let state: OmniStreamState = {
        transcript: [],
        sessionDiffs: [],
        pendingApprovals: [],
        pendingForms: [],
        isRunning: false,
        pendingTurns: 0,
        liveTps: 0,
        sessions: [],
        activeSession: null,
        mode: "code",
      };
      const ctx = {
        currentSessionId: fixture.sessionId,
        mode: "code" as const,
        metrics: { startMs: 0, chars: 0 },
        snapshotCutoff: new Map<string, number>(),
      };

      for (const rawEvent of scenario.events) {
        const parsed = OmniSSEEventSchema.parse(rawEvent);
        const result = reduceOmniEvent(state, parsed, ctx);
        state = { ...state, ...result.state };
      }

      const assistant = state.transcript.find((e) => e.id === scenario.expected.assistantId);
      expect(assistant).toBeDefined();
      expect(assistant?.streaming).toBe(scenario.expected.assistantStreaming);
      expect(state.isRunning).toBe(scenario.expected.isRunning);

      if (scenario.expected.assistantContent !== undefined) {
        expect(assistant?.content).toBe(scenario.expected.assistantContent);
      }
      if (scenario.expected.assistantReasoning !== undefined) {
        expect(reasoningFromParts(assistant!.parts)).toBe(scenario.expected.assistantReasoning);
      }
      if (scenario.expected.toolName !== undefined) {
        const tools = toolsFromParts(assistant!.parts);
        expect(tools[0]?.toolName).toBe(scenario.expected.toolName);
        expect(tools[0]?.status).toBe(scenario.expected.toolStatus);
      }
      if (scenario.expected.pendingApprovalsCount !== undefined) {
        expect(state.pendingApprovals.length).toBe(scenario.expected.pendingApprovalsCount);
      }
      if (scenario.expected.pendingTurns !== undefined) {
        expect(state.pendingTurns).toBe(scenario.expected.pendingTurns);
      }
      if (scenario.expected.assistantInterrupted !== undefined) {
        expect(Boolean(assistant?.interrupted)).toBe(scenario.expected.assistantInterrupted);
      }
      if (scenario.expected.errorMessage !== undefined) {
        expect(assistant?.error).toBe(scenario.expected.errorMessage);
      }
    });
  }
});
