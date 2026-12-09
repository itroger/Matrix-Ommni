import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

/**
 * WKWebView render bundle for Matrix-AI.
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
    rolldownOptions: {
      output: {
        codeSplitting: {
          // 自动 chunk 超过 ~450 kB 时继续在模块边界处拆分,
          // 保证单 chunk(除无法再分的单模块语法文件外)不触发 500 kB 告警。
          maxSize: 450_000,
          groups: [
            // React 运行时:入口必载,单独成 chunk,业务代码更新时 vendor 可复用缓存。
            {
              name: "vendor-react",
              test: /node_modules[\\/](react|react-dom|scheduler)[\\/]/,
              priority: 30,
            },
            // streamdown + unified/remark/rehype 渲染栈:同为入口必载,
            // 独立成 chunk 与业务代码解耦。
            {
              name: "vendor-markdown",
              test: /node_modules[\\/](streamdown|marked|remend|unified|remark-[\w-]+|rehype-[\w-]+|mdast-util-[\w-]+|micromark[\w.-]*|unist-util-[\w-]+|hast-util-[\w-]+|vfile[\w.-]*|trough|bail|devlop|clsx|tailwind-merge|html-url-attributes|property-information|space-separated-tokens|comma-separated-tokens|web-namespaces|zwitch|stringify-entities|parse-entities|trim-lines|decode-named-character-reference|character-reference-invalid)[\\/]/,
              priority: 20,
            },
            // KaTeX 数学渲染:仅在内容包含公式时才会被拉起,保持独立按需 chunk。
            {
              name: "vendor-katex",
              test: /node_modules[\\/]katex[\\/]/,
              priority: 25,
            },
            // mermaid 图形栈(d3/cytoscape/roughjs 等):仅在出现图表时按需加载,
            // 组内再用 maxSize 拆成 <450 kB 的多个并行 chunk。
            {
              name: "vendor-graphviz",
              test: /node_modules[\\/](mermaid|@mermaidcipher|cytoscape|d3[\w-]*|khroma|roughjs|dagre|elk[\w-]*|path-data-parser|points-on-(curve|path))[\\/]/,
              priority: 15,
              maxSize: 450_000,
            },
          ],
        },
      },
    },
  },
});
