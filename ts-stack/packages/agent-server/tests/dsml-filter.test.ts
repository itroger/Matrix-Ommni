import { describe, expect, it } from "bun:test";
import { DsmlStreamFilter, stripLeakedDsml } from "../src/mastra/adapters/dsml-filter.ts";

describe("DsmlStreamFilter", () => {
  it("passes normal markdown and angle brackets through unchanged", () => {
    const input = "# Title\n\nUse `a < b` and `<div>ok</div>` in markdown.";
    expect(stripLeakedDsml(input)).toBe(input);
  });

  it("strips fullwidth DSML tool-call blocks including leaked working memory", () => {
    const leaked = [
      "前面正常回复。\n",
      "<｜DSML｜ calls>\n",
      '<｜DSML｜ invoke name="updateWorkingMemory">\n',
      '<｜DSML｜ parameter name="memory" string="true"># User Profile\n## Identity\n</｜DSML｜ parameter>\n',
      "</｜DSML｜ invoke>\n",
      "</｜DSML｜ calls>\n",
      "后面正常回复。",
    ].join("");

    expect(stripLeakedDsml(leaked)).toBe("前面正常回复。\n后面正常回复。");
  });

  it("handles DSML markers split across tiny streaming chunks", () => {
    const leaked =
      'Hello <｜DSML｜ calls><｜DSML｜ invoke name="x"></｜DSML｜ invoke></｜DSML｜ calls>World';
    const filter = new DsmlStreamFilter();
    let out = "";
    for (let i = 0; i < leaked.length; i += 2) {
      out += filter.push(leaked.slice(i, i + 2));
    }
    out += filter.flush();
    expect(out).toBe("Hello World");
  });

  it("drops unclosed ASCII DSML blocks on flush", () => {
    const leaked = 'Before <|DSML|function_calls><|DSML|invoke name="foo">unclosed';
    expect(stripLeakedDsml(leaked)).toBe("Before ");
  });
});

it("keeps text stable at every split including comparisons, CRLF, and code examples", () => {
  const call = "<|dsml|calls>private</|dsml|calls>";
  for (const [input, expected] of [
    [`a < b ${call}b`, "a < b b"],
    [`A${call}\r\nB`, "AB"],
    [`A${call}\n\nB`, "A\nB"],
    [`A<｜dsml｜ invoke name='x'>${"x".repeat(100)}</｜dsml｜ invoke>B`, "AB"],
    [`\`${call}\`${call}`, `\`${call}\``],
    [`\`\`\`xml\n${call}\n\`\`\`\n${call}`, `\`\`\`xml\n${call}\n\`\`\`\n`],
    ["<|DSML|callsExtra>ok", "<|DSML|callsExtra>ok"],
  ] as const) {
    for (let i = 0; i <= input.length; i++) {
      const filter = new DsmlStreamFilter();
      expect(filter.push(input.slice(0, i)) + filter.push(input.slice(i)) + filter.flush()).toBe(
        expected,
      );
    }
  }
});
