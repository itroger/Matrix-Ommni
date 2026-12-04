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
  },
});
