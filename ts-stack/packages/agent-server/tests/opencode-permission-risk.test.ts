import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifyOpencodePermissionRisk } from "../src/opencode/permissions/approval.ts";

const WORKSPACE = "/Users/dev/projects/Matrix-Agent";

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
    expect(
      classifyOpencodePermissionRisk("read", ["~/.config/opencode/opencode.json"], WORKSPACE),
    ).toBe("high");
    expect(classifyOpencodePermissionRisk("read", ["../../../secrets.txt"], WORKSPACE)).toBe(
      "high",
    );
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

  test("read-like actions with empty resources fail closed to medium", () => {
    expect(classifyOpencodePermissionRisk("read", [], WORKSPACE)).toBe("medium");
    expect(classifyOpencodePermissionRisk("grep", ["", "   "], WORKSPACE)).toBe("medium");
  });

  test("reads through symlinks escaping workspace or pointing to sensitive files are high risk", () => {
    const root = mkdtempSync(join(tmpdir(), "matrix-oc-root-"));
    const outside = mkdtempSync(join(tmpdir(), "matrix-oc-outside-"));
    try {
      writeFileSync(join(outside, "secret.txt"), "top secret");
      writeFileSync(join(root, ".env"), "API_KEY=123");
      writeFileSync(join(root, "README.md"), "# ok");
      symlinkSync(join(outside, "secret.txt"), join(root, "escape-link"), "file");
      symlinkSync(join(root, ".env"), join(root, "env-link"), "file");

      expect(classifyOpencodePermissionRisk("read", ["README.md"], root)).toBe("low");
      expect(classifyOpencodePermissionRisk("read", ["escape-link"], root)).toBe("high");
      expect(classifyOpencodePermissionRisk("read", ["env-link"], root)).toBe("high");
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });
});
