import { describe, expect, test } from "bun:test";
import { DEFAULT_MODEL_TIER, DEFAULT_MODEL_TIER_BY_MODE } from "@matrix-agent/shared-types";
import { useOmniWorkbenchStore } from "../src/state/omni-workbench-store.ts";

describe("default model policy", () => {
  test("shared defaults route every mode to local", () => {
    expect(DEFAULT_MODEL_TIER).toBe("local");
    expect(DEFAULT_MODEL_TIER_BY_MODE).toEqual({ chat: "local", code: "local" });
  });

  test("web workbench boots chat and code with local tier", () => {
    expect(useOmniWorkbenchStore.getState().modelTierByMode).toEqual({
      chat: "local",
      code: "local",
    });
  });
});
