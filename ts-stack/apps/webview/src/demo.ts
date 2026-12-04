/**
 * demo.ts — browser-only dev preview.
 *
 * When `vite dev` runs outside WKWebView there is no Swift bridge, so this
 * seeds the store with a representative session and replays a fake stream to
 * exercise ReasoningBlock / MarkdownBlock / ToolCallRow live states.
 * It is a no-op inside the app bundle unless explicitly invoked.
 */

import type { ChatMessage, NativeBridgeHandle } from "@matrix-agent/markdown-renderer";

const ANSWER = `## WKWebView 渲染包

这是一个 **纯 React SPA**（Vite + React + TypeScript），通过 \`packages/markdown-renderer\` 与 Web 工作台共享：

- 同一套 Streamdown 排版与 Shiki 代码高亮
- 同一套折叠式思考 / 工具调用组件
- 版本化桥接协议（\`v: 1\`）与 Swift \`MarkdownWebBridge\` 逐字段对齐

\`\`\`ts
window.NativeBridge.dispatch(JSON.stringify({
  v: 1,
  type: "appendChunk",
  payload: { messageId: "a1", delta: "…", target: "content" },
}));
\`\`\`
`;

const REASONING =
  "用户想确认渲染包在离线场景的可用性。\n检查 LocalAssetSchemeHandler 的 app://local 解析。\n确认 Streamdown 依赖已打包进静态产物。";

export function seedDemoStream(bridge: NativeBridgeHandle): void {
  const { store } = bridge;

  store.setMessages([
    {
      id: "u1",
      role: "user",
      order: 0,
      content: "给我介绍一下这个 WKWebView 渲染包的架构。",
      streamState: "done",
    },
    {
      id: "a1",
      role: "assistant",
      order: 1,
      content: "",
      reasoning: "",
      streamState: "streaming",
    },
    {
      id: "t1",
      role: "tool",
      order: 2,
      content: "WebAssets/index.html → 200 OK",
      toolName: "read",
      toolStatus: "succeeded",
      streamState: "done",
    },
  ] satisfies ChatMessage[]);

  // Replay a fake reasoning + answer stream, chunk by chunk.
  const chunk = (target: "content" | "reasoning", text: string, delay = 14): Promise<void> =>
    new Promise((resolve) => {
      let i = 0;
      const timer = setInterval(() => {
        i += 2;
        store.appendChunk("a1", text.slice(Math.max(0, i - 2), i), target);
        if (i >= text.length) {
          clearInterval(timer);
          resolve();
        }
      }, delay);
    });

  void chunk("reasoning", REASONING).then(() =>
    chunk("content", ANSWER).then(() =>
      store.finishStream("a1", { promptTokens: 312, completionTokens: 548, totalTokens: 860 }),
    ),
  );
}
