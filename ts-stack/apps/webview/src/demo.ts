/**
 * demo.ts — browser-only dev preview.
 *
 * When `vite dev` runs outside WKWebView there is no Swift bridge, so this
 * seeds the store with a representative session and replays a fake stream to
 * exercise PartsTimeline / MarkdownBlock / ToolCallRow live states.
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
  type: "upsertMessage",
  payload: { message: { id: "a1", role: "assistant", order: 1, content: "", streamState: "streaming", parts: [] } },
}));
\`\`\`
`;

const REASONING =
  "用户想确认渲染包在离线场景的可用性。\n检查 LocalAssetSchemeHandler 的 app://local 解析。\n确认 Streamdown 依赖已打包进静态产物。";

export function seedDemoStream(bridge: NativeBridgeHandle): void {
  const { store } = bridge;

  const toolPart = {
    kind: "tool" as const,
    partId: "t1",
    callId: "t1",
    toolName: "read",
    args: {},
    status: "success" as const,
    result: "WebAssets/index.html → 200 OK",
    startedAt: new Date().toISOString(),
  };

  const base: ChatMessage = {
    id: "a1",
    role: "assistant",
    order: 1,
    content: "",
    streamState: "streaming",
    parts: [],
    mode: "chat",
    modelId: "demo-model",
    createdAt: new Date().toISOString(),
  };

  store.setMessages([
    {
      id: "u1",
      role: "user",
      order: 0,
      content: "给我介绍一下这个 WKWebView 渲染包的架构。",
      streamState: "done",
    },
    {
      id: "t1",
      role: "assistant",
      order: 1,
      content: "",
      streamState: "done",
      parts: [toolPart],
    },
    base,
  ]);

  const streamPart = (kind: "content" | "reasoning", text: string, delay = 14): Promise<void> =>
    new Promise((resolve) => {
      let i = 0;
      const partId = kind === "content" ? "p-content" : "p-reasoning";
      const timer = setInterval(() => {
        i += 2;
        const nextText = text.slice(0, i);
        const parts =
          kind === "content"
            ? [
                { kind: "reasoning" as const, partId: "p-reasoning", text: REASONING },
                { kind: "text" as const, partId: "p-content", text: nextText },
              ]
            : [{ kind: "reasoning" as const, partId: "p-reasoning", text: nextText }];
        store.upsertMessage({ ...base, parts });
        if (i >= text.length) {
          clearInterval(timer);
          resolve();
        }
      }, delay);
    });

  void streamPart("reasoning", REASONING).then(() =>
    streamPart("content", ANSWER).then(() =>
      store.upsertMessage({
        ...base,
        streamState: "done",
        completedAt: new Date().toISOString(),
        usage: { promptTokens: 312, completionTokens: 548, totalTokens: 860 },
        parts: [
          { kind: "reasoning", partId: "p-reasoning", text: REASONING },
          toolPart,
          { kind: "text", partId: "p-content", text: ANSWER },
        ],
      }),
    ),
  );
}
