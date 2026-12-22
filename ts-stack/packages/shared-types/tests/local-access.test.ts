import { describe, expect, test } from "bun:test";
import {
  buildAllowedHostnames,
  LOOPBACK_HOSTNAMES,
  normalizeHostHeader,
  WILDCARD_BIND_HOSTS,
} from "../src/local-access.ts";

describe("normalizeHostHeader", () => {
  test("drops ports and IPv6 brackets", () => {
    expect(normalizeHostHeader("127.0.0.1:8080")).toBe("127.0.0.1");
    expect(normalizeHostHeader("localhost:8000")).toBe("localhost");
    expect(normalizeHostHeader("[::1]:8080")).toBe("::1");
    expect(normalizeHostHeader("evil.example")).toBe("evil.example");
  });

  test("normalizes case and whitespace, returns null for empty", () => {
    expect(normalizeHostHeader("  LOCALHOST:80 ")).toBe("localhost");
    expect(normalizeHostHeader(undefined)).toBeNull();
    expect(normalizeHostHeader(null)).toBeNull();
    expect(normalizeHostHeader("")).toBeNull();
  });

  test("treats multi-colon values as bare IPv6 literals", () => {
    expect(normalizeHostHeader("::1")).toBe("::1");
  });
});

describe("buildAllowedHostnames", () => {
  test("always includes loopback hostnames", () => {
    const allowed = buildAllowedHostnames("0.0.0.0");
    for (const host of LOOPBACK_HOSTNAMES) expect(allowed.has(host)).toBe(true);
    expect(allowed.size).toBe(LOOPBACK_HOSTNAMES.size);
  });

  test("adds the configured bind host unless it is a wildcard", () => {
    expect(buildAllowedHostnames("192.168.1.10:8080").has("192.168.1.10")).toBe(true);
    for (const wildcard of WILDCARD_BIND_HOSTS) {
      expect(buildAllowedHostnames(wildcard).has("0.0.0.0")).toBe(false);
    }
  });

  test("accepts explicitly trusted extra hosts (Tailscale/LAN)", () => {
    const allowed = buildAllowedHostnames("0.0.0.0", [
      "100.64.12.7:8080",
      "mac-mini.tailnet-name.ts.net",
    ]);
    expect(allowed.has("100.64.12.7")).toBe(true);
    expect(allowed.has("mac-mini.tailnet-name.ts.net")).toBe(true);
    expect(allowed.has("evil.example")).toBe(false);
  });

  test("never turns extra hosts into a wildcard allowlist", () => {
    for (const wildcard of WILDCARD_BIND_HOSTS) {
      expect(buildAllowedHostnames("0.0.0.0", [wildcard]).has("evil.example")).toBe(false);
      // Wildcard entries are simply dropped from the allowlist.
      expect(
        [...WILDCARD_BIND_HOSTS].every((w) => !buildAllowedHostnames("0.0.0.0", [w]).has(w)),
      ).toBe(true);
    }
  });
});
