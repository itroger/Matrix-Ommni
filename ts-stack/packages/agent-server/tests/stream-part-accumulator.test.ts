import { describe, expect, test } from "bun:test";
import { StreamPartAccumulator } from "../src/engines/stream-part-accumulator.ts";

describe("StreamPartAccumulator", () => {
  test("streams deltas and assembles text", () => {
    const stream = new StreamPartAccumulator();
    stream.start("m:0");
    expect(stream.delta("m:0", "Hello ")).toBe("Hello ");
    expect(stream.delta("m:0", "world")).toBe("world");
    expect(stream.finalText()).toBe("Hello world");
  });

  test("emits the full durable text when no deltas arrived", () => {
    const stream = new StreamPartAccumulator();
    stream.start("m:0");
    expect(stream.end("m:0", "Complete answer")).toBe("Complete answer");
    expect(stream.finalText()).toBe("Complete answer");
  });

  test("emits only the missing suffix when deltas were partially lost", () => {
    const stream = new StreamPartAccumulator();
    stream.delta("m:0", "Hello ");
    expect(stream.end("m:0", "Hello world")).toBe("world");
    expect(stream.finalText()).toBe("Hello world");
  });

  test("separates multiple parts and stays authoritative on retry mismatch", () => {
    const stream = new StreamPartAccumulator();
    stream.delta("m:0", "First step.");
    stream.delta("m:1", "Retry attempt that failed.");
    // The ended text for the retried part differs from the deltas.
    expect(stream.end("m:1", "Final retry text.")).toBe("");
    stream.delta("m:2", "Final answer.");
    expect(stream.finalText()).toBe(
      "First step.\n\nFinal retry text.\n\nFinal answer.",
    );
  });

  test("does not emit a suffix out of order after a newer part started", () => {
    const stream = new StreamPartAccumulator();
    stream.delta("m:0", "part one");
    stream.delta("m:1", "part two");
    expect(stream.end("m:0", "part one complete")).toBe("");
    expect(stream.finalText()).toBe("part one complete\n\npart two");
  });

  test("ignores deltas after the authoritative end", () => {
    const stream = new StreamPartAccumulator();
    expect(stream.end("m:0", "done")).toBe("done");
    expect(stream.delta("m:0", " late")).toBe("");
    expect(stream.finalText()).toBe("done");
  });

  test("dedupes repeated ended events", () => {
    const stream = new StreamPartAccumulator();
    expect(stream.end("m:0", "answer")).toBe("answer");
    expect(stream.end("m:0", "answer")).toBe("");
    expect(stream.finalText()).toBe("answer");
  });

  test("keeps streamed deltas when the ended payload is empty", () => {
    const stream = new StreamPartAccumulator();
    stream.delta("m:0", "Hello");
    expect(stream.end("m:0", "")).toBe("");
    expect(stream.finalText()).toBe("Hello");
  });
});
