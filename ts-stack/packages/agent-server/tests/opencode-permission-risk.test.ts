import { describe, expect, test } from "bun:test";
import { classifyOpencodePermissionRisk } from "../src/engines/opencode-turn-runner.ts";

const WORKSPACE = "/Users/dev/projects/Matrix-AI";

describe("classifyOpencodePermissionRisk", () => {
  test("mutating and external-directory actions are always high risk", () => {
    for (const action of [
      "shell",
      "edit",
      "write",
      "patch",
      "external_directory",
      "subagent",
      "execute",
    ]) {
      expect(classifyOpencodePermissionRisk(action, ["whatever"], WORKSPACE)).toBe("high");
    }
  });

  test("reads of sensitive files never auto-approve", () => {
    expect(classifyOpencodePermissionRisk("read", [".env"], WORKSPACE)).toBe("high");
    expect(classifyOpencodePermissionRisk("read", ["config/.env.production"], WORKSPACE)).toBe(
      "high",
    );
    expect(classifyOpencodePermissionRisk("read", ["keys/prod.pem"], WORKSPACE)).toBe("high");
    expect(classifyOpencodePermissionRisk("read", ["~/.ssh/id_ed25519"], WORKSPACE)).toBe("high");
  });

  test("reads outside the workspace are high risk even when the action looks safe", () => {
    expect(classifyOpencodePermissionRisk("read", ["/etc/passwd"], WORKSPACE)).toBe("high");
    expect(classifyOpencodePermissionRisk("read", ["~/.config/opencode/opencode.json"], WORKSPACE)).toBe(
      "high",
    );
    expect(classifyOpencodePermissionRisk("read", ["../../../secrets.txt"], WORKSPACE)).toBe("high");
    expect(classifyOpencodePermissionRisk("grep", ["/var/log/system.log"], WORKSPACE)).toBe("high");
  });

  test("plain in-workspace reads stay low risk", () => {
    expect(classifyOpencodePermissionRisk("read", ["src/index.ts"], WORKSPACE)).toBe("low");
    expect(classifyOpencodePermissionRisk("glob", ["**/*.test.ts"], WORKSPACE)).toBe("low");
    expect(classifyOpencodePermissionRisk("grep", [" ApprovalGate "], WORKSPACE)).toBe("low");
  });

  test("unrecognized actions fall back to medium (still requires approval)", () => {
    expect(classifyOpencodePermissionRisk("webfetch", ["https://example.com"], WORKSPACE)).toBe(
      "medium",
    );
    expect(classifyOpencodePermissionRisk("someplugin_dothat", ["*"], WORKSPACE)).toBe("medium");
    expect(classifyOpencodePermissionRisk("opencode.permission", [], WORKSPACE)).toBe("medium");
  });
});
