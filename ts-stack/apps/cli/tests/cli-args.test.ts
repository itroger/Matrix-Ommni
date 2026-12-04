import { describe, expect, test } from "bun:test";
import path from "node:path";
import { parseCliArgs } from "../src/cli-args.ts";

describe("parseCliArgs", () => {
  test("parses modes, tiers, directories, sessions and positional prompts", () => {
    const options = parseCliArgs([
      "--mode",
      "code",
      "--tier",
      "cloud-fast",
      "--dir",
      "src",
      "--session",
      "session-1",
      "--theme",
      "matrix",
      "--pipe",
      "fix",
      "the",
      "bug",
    ]);

    expect(options.mode).toBe("code");
    expect(options.modelTier).toBe("cloud-fast");
    expect(options.directory).toBe(path.resolve("src"));
    expect(options.sessionId).toBe("session-1");
    expect(options.theme).toBe("matrix");
    expect(options.pipe).toBe(true);
    expect(options.initialPrompt).toBe("fix the bug");
  });

  test("supports --flag=value forms, short aliases and attachments", () => {
    const options = parseCliArgs([
      "--url=http://localhost:3999",
      "--token=secret",
      "--mode=chat",
      "--tier=local",
      "-d",
      "packages",
      "-s",
      "session-2",
      "--attach",
      "README.md",
      "-p",
      "--help",
    ]);

    expect(options.url).toBe("http://localhost:3999");
    expect(options.authToken).toBe("secret");
    expect(options.mode).toBe("chat");
    expect(options.modelTier).toBe("local");
    expect(options.directory).toBe(path.resolve("packages"));
    expect(options.sessionId).toBe("session-2");
    expect(options.attachments).toEqual([path.resolve("README.md")]);
    expect(options.pipe).toBe(true);
    expect(options.showHelp).toBe(true);
  });

  test("falls back safely for unknown modes, tiers and bare flags", () => {
    const options = parseCliArgs([
      "--mode",
      "nonsense",
      "--tier",
      "nonsense",
      "--unknown-flag",
      "prompt",
    ]);

    expect(options.mode).toBe("chat");
    expect(options.modelTier).toBe("local");
    expect(options.initialPrompt).toBe("prompt");
  });
});
