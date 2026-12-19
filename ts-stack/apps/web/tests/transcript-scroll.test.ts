import { describe, expect, test } from "bun:test";
import {
  planTranscriptScroll,
  shouldShowJumpButton,
} from "../src/components/workbench/transcript-scroll.ts";

describe("transcript scroll", () => {
  test("shows the jump button only when scrolled far from the bottom", () => {
    expect(shouldShowJumpButton({ scrollHeight: 2000, scrollTop: 0, clientHeight: 800 })).toBe(
      true,
    );
    expect(shouldShowJumpButton({ scrollHeight: 300, scrollTop: 0, clientHeight: 800 })).toBe(
      false,
    );
  });

  test("switching from a scrolled long session to a short session resets the button", () => {
    const plan = planTranscriptScroll({
      sessionChanged: true,
      // A short session cannot scroll, so no scroll event will fire to hide it.
      metrics: { scrollHeight: 300, scrollTop: 0, clientHeight: 800 },
      userJustSent: false,
      streaming: false,
      hasPendingForm: false,
    });
    expect(plan).toEqual({ behavior: "auto", showJump: false });
  });

  test("switching sessions always snaps to the bottom of the new transcript", () => {
    const plan = planTranscriptScroll({
      sessionChanged: true,
      metrics: { scrollHeight: 4000, scrollTop: 100, clientHeight: 800 },
      userJustSent: false,
      streaming: false,
      hasPendingForm: false,
    });
    expect(plan).toEqual({ behavior: "auto", showJump: false });
  });

  test("keeps the button visible when entries change while reading history", () => {
    const plan = planTranscriptScroll({
      sessionChanged: false,
      metrics: { scrollHeight: 3000, scrollTop: 100, clientHeight: 800 },
      userJustSent: false,
      streaming: true,
      hasPendingForm: false,
    });
    expect(plan).toEqual({ behavior: null, showJump: true });
  });

  test("sending a new user turn scrolls to bottom and hides the button", () => {
    const plan = planTranscriptScroll({
      sessionChanged: false,
      metrics: { scrollHeight: 3000, scrollTop: 100, clientHeight: 800 },
      userJustSent: true,
      streaming: true,
      hasPendingForm: false,
    });
    expect(plan).toEqual({ behavior: "auto", showJump: false });
  });
});
