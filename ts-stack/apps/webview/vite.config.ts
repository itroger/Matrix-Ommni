import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

/**
 * WKWebView render bundle for Matrix-Agent.
 *
 * The build output (`dist/`) is a fully static, offline-capable SPA that is
 * served by AgentCoreKit's `LocalAssetSchemeHandler` under the custom
 * `app://local/` scheme from the app bundle's `WebAssets/` directory.
 *
 * - `base: "./"` keeps asset URLs relative, so the bundle works under any
 *   custom scheme origin (and even `file://` during local smoke tests).
 * - No SSR, no routing, no network calls: the Swift `MarkdownWebBridge`
 *   pushes state through `window.NativeBridge.dispatch(...)`.
 */
export default defineConfig({
  base: "./",
  plugins: [react(), tailwindcss()],
  build: {
    outDir: "dist",
    target: "es2022",
    // 剩余超 500 kB 的 chunk 均为"单个模块"的按需加载文件(shiki 语法表
    // 如 cpp/emacs-lisp、mermaid 内联的 d3),已无法在模块边界继续拆分,
    // 且不参与首屏加载,故将告警阈值放宽到 800 kB。
    chunkSizeWarningLimit: 800,
    // ⚠️ 不要对渲染栈做自定义 codeSplitting 分组/拆分。
    // streamdown 的 dist 在模块顶层执行 `{ ...defaultSchema.protocols }`
    // (hast-util-sanitize,无空值保护):rolldown 的 maxSize 拆分会把
    // streamdown 与 hast-util-sanitize 切进不同的 vendor chunk 并破坏
    // 初始化顺序,令 defaultSchema 在求值时为 undefined,整个渲染包在
    // WKWebView 加载即抛 `undefined is not an object (evaluating
    // 'r.protocols')`,四端 Transcript 全白屏。若要恢复分组,必须保证
    // streamdown 及其统一/unified 依赖落在同一个 chunk 内。
  },
});
