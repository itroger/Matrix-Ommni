import { describe, expect, test } from "bun:test";
import { composerPrimaryAction } from "../src/components/workbench/composer/composer-utils.tsx";

describe("composerPrimaryAction", () => {
  test("keeps the mic/stop control while voice input is listening", () => {
    expect(composerPrimaryAction({ isRunning: false, listening: true, hasContent: false })).toBe(
      "mic",
    );
    // Live transcript fills the composer, but recording must stay stoppable.
    expect(composerPrimaryAction({ isRunning: false, listening: true, hasContent: true })).toBe(
      "mic",
    );
  });

  test("shows send after listening ends with content", () => {
    expect(composerPrimaryAction({ isRunning: false, listening: false, hasContent: true })).toBe(
      "send",
    );
  });

  test("shows mic when idle and empty, stop while generating", () => {
    expect(composerPrimaryAction({ isRunning: false, listening: false, hasContent: false })).toBe(
      "mic",
    );
    expect(composerPrimaryAction({ isRunning: true, listening: false, hasContent: true })).toBe(
      "stop",
    );
    expect(composerPrimaryAction({ isRunning: true, listening: true, hasContent: false })).toBe(
      "stop",
    );
  });
});
