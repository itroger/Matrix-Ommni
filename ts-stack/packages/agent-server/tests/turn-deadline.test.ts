import { describe, expect, test } from "bun:test";
import { TurnDeadline } from "../src/engines/turn-deadline.ts";

describe("TurnDeadline", () => {
  test("aborts with a TimeoutError DOMException after the idle budget", async () => {
    const deadline = new TurnDeadline(20);
    expect(deadline.aborted).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(deadline.aborted).toBe(true);
    const reason = deadline.signal.reason as DOMException;
    expect(reason.name).toBe("TimeoutError");
    expect(reason.message).toBe("The operation timed out.");
    // A settled deadline must not re-arm.
    deadline.touch();
    deadline.resume();
    expect(deadline.aborted).toBe(true);
  });

  test("touch() pushes the deadline out, surviving a longer active stream", async () => {
    const deadline = new TurnDeadline(30);
    for (let i = 0; i < 5; i++) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(deadline.aborted).toBe(false);
      deadline.touch();
    }
    deadline.dispose();
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(deadline.aborted).toBe(false); // dispose() cancelled the pending timer
  });

  test("suspend() freezes the deadline while a slow tool executes", async () => {
    const deadline = new TurnDeadline(30);
    deadline.suspend();
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(deadline.aborted).toBe(false); // frozen: image.generate may run minutes
    deadline.resume();
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(deadline.aborted).toBe(true); // re-armed and expired afterwards
  });

  test("nested suspend/resume keeps the deadline frozen until the last resume", async () => {
    const deadline = new TurnDeadline(30);
    deadline.suspend();
    deadline.suspend();
    deadline.resume();
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(deadline.aborted).toBe(false); // one suspension still active
    deadline.resume();
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(deadline.aborted).toBe(true);
  });

  test("an external (user stop) signal aborts immediately and propagates its reason", () => {
    const external = new AbortController();
    external.abort(new Error("stopped by user"));
    const deadline = new TurnDeadline(60_000, external.signal);
    expect(deadline.aborted).toBe(true);
    expect((deadline.signal.reason as Error).message).toBe("stopped by user");
  });

  test("dispose() clears the pending timer without aborting", async () => {
    const deadline = new TurnDeadline(20);
    deadline.dispose();
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(deadline.aborted).toBe(false);
  });
});
