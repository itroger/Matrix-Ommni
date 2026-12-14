import { expect, test } from "bun:test";
import { routeTurn } from "../src/turns/intent.ts";

test("only explicit code mode selects OpenCode", () => {
  for (const content of ["修复 main.ts", "@opencode 继续", "/code 继续", "画一只猫"]) {
    const input = { platform: "cli" as const, content };
    expect(routeTurn(input)).toEqual({ mode: "chat", input });
    expect(routeTurn({ ...input, turnMode: "code" }).mode).toBe("code");
    expect(routeTurn({ ...input, turnMode: "image" }).mode).toBe("chat");
  }
});
