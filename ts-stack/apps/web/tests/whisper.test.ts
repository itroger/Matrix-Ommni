import { describe, expect, test } from "bun:test";
import { cleanWhisperText } from "../src/hooks/use-whisper-recognition.ts";
import { resampleLinear } from "../src/lib/pcm.ts";

describe("cleanWhisperText", () => {
  test("strips silent-audio hallucination artifacts", () => {
    expect(cleanWhisperText("谢谢观看。")).toBe("");
    expect(cleanWhisperText("[BLANK_AUDIO]")).toBe("");
    expect(cleanWhisperText("你好(背景音乐)")).toBe("你好");
    expect(cleanWhisperText("好的……")).toBe("好的");
    expect(cleanWhisperText("测试。。。。。")).toBe("测试");
  });

  test("collapses meaningless whitespace between CJK characters", () => {
    expect(cleanWhisperText("你 好 吗")).toBe("你好吗");
    // Latin runs keep their spaces.
    expect(cleanWhisperText("hello world")).toBe("hello world");
  });

  test("keeps normal sentences intact", () => {
    expect(cleanWhisperText("帮我写一个排序算法")).toBe("帮我写一个排序算法");
  });
});

describe("resampleLinear", () => {
  test("passthrough when rates match", () => {
    const input = new Float32Array([0.5, 0.25, 0.75]);
    expect(resampleLinear(input, 16000, 16000)).toBe(input);
  });

  test("halves the sample count when target rate halves", () => {
    const input = new Float32Array([0, 0.5, 1, 0.5]);
    const out = resampleLinear(input, 32000, 16000);
    expect(out.length).toBe(2);
    expect(out[0]).toBeCloseTo(0);
    expect(out[1]).toBeCloseTo(1, 1);
  });

  test("interpolates between samples", () => {
    // 48k -> 16k thirds the length; index 1 sits at source position 3.
    const input = new Float32Array([0, 1, 2, 3, 4, 5, 6, 7, 8]);
    const out = resampleLinear(input, 48000, 16000);
    expect(out.length).toBe(3);
    expect(out[0]).toBeCloseTo(0);
    expect(out[1]).toBeCloseTo(3);
    expect(out[2]).toBeCloseTo(6);
  });

  test("returns empty for inputs shorter than one output sample", () => {
    const out = resampleLinear(new Float32Array([0.1]), 48000, 16000);
    expect(out.length).toBe(0);
  });
});
