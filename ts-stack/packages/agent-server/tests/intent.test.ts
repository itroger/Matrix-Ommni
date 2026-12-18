import { expect, test } from "bun:test";
import {
  openCodeCommandTurnIntent,
  openCodeSkillResumeTurnIntent,
  parseTurnIntent,
  routeTurn,
  turnIntentMode,
} from "../src/turns/intent.ts";

test("only explicit code mode enters Code mode", () => {
  for (const content of ["修复 main.ts", "@opencode 继续", "/code 继续", "画一只猫"]) {
    const input = { platform: "cli" as const, content };
    expect(routeTurn(input)).toEqual({ mode: "chat", input });
    expect(routeTurn({ ...input, turnMode: "code" }).mode).toBe("code");
    expect(routeTurn({ ...input, turnMode: "image" }).mode).toBe("chat");
  }
});

test("serializable TurnIntent distinguishes command and skill resume tasks", () => {
  const command = openCodeCommandTurnIntent({
    name: "/review",
    text: "src/app.ts",
    platform: "web",
  });
  expect(command.kind).toBe("opencode.command");
  expect(command.content).toBe("/review src/app.ts");
  expect(turnIntentMode(command)).toBe("code");
  expect(parseTurnIntent(JSON.parse(JSON.stringify(command)))).toEqual(command);

  const skill = openCodeSkillResumeTurnIntent({
    id: "tdd",
    resume: false,
    platform: "cli",
  });
  expect(skill.kind).toBe("opencode.skill");
  expect(skill.skill.resume).toBe(true);
  expect(skill.content).toBe("[skill] tdd");
  expect(turnIntentMode(skill)).toBe("code");
  expect(parseTurnIntent(JSON.parse(JSON.stringify(skill)))).toEqual(skill);
});
