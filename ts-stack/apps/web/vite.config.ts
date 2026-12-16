import type { IncomingMessage, ServerResponse } from "node:http";
import { LOOPBACK_HOSTNAMES, normalizeHostHeader } from "@matrix-agent/shared-types/local-access";
import { readLocalAuthToken } from "@matrix-agent/shared-types/local-auth";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

// Defense-in-depth for markdown-rendered images: model/RAG output can embed
// arbitrary remote image URLs; without an img-src restriction the browser
// would fetch them (IP leak / tracking pixels). The markdown renderer
// (@matrix-agent/markdown-renderer streamdown.tsx) already degrades external
// images to plain links — this header is the enforcement backstop and also
// covers any <img> that slips past the renderer (e.g. raw HTML in markdown).
// Only same-origin, data: and blob: sources may load; everything else
// (https:, protocol-relative, foreign schemes) is blocked at the network
// layer. Other CSP directives are intentionally left unset here.
const MARKDOWN_IMAGE_CSP = "img-src 'self' data: blob:";

/**
 * Serves the agent-server's local auth token to the same-origin web UI on
 * `/api/local-token` (both `vite dev` and `vite preview`).
 * Host is restricted to loopback so DNS rebinding cannot read it. The token
 * itself lives in the macOS Keychain, so other local users cannot read it
 * either.
 */
function handleLocalToken(
  req: IncomingMessage,
  res: ServerResponse,
  next: () => void,
): void {
  const pathname = req.url?.split("?")[0];
  if (pathname !== "/api/local-token") {
    next();
    return;
  }

  if (req.method !== "GET") {
    res.statusCode = 405;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ error: "Method not allowed" }));
    return;
  }

  const hostname = normalizeHostHeader(req.headers.host);
  if (!hostname || !LOOPBACK_HOSTNAMES.has(hostname)) {
    res.statusCode = 403;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ error: "Host not allowed" }));
    return;
  }

  const token = readLocalAuthToken();
  res.statusCode = 200;
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Pragma", "no-cache");
  res.end(JSON.stringify({ token: token || null }));
}

function localTokenPlugin(): Plugin {
  return {
    name: "matrix-local-token",
    configureServer(server) {
      server.middlewares.use(handleLocalToken);
    },
    configurePreviewServer(server) {
      server.middlewares.use(handleLocalToken);
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), localTokenPlugin()],
  server: {
    host: "127.0.0.1",
    port: 3001,
    headers: {
      "Content-Security-Policy": MARKDOWN_IMAGE_CSP,
    },
  },
  preview: {
    host: "127.0.0.1",
    port: 3001,
    headers: {
      "Content-Security-Policy": MARKDOWN_IMAGE_CSP,
    },
  },
  worker: {
    format: "es",
  },
  build: {
    outDir: "dist",
    target: "es2022",
    chunkSizeWarningLimit: 800,
    // ⚠️ 不要对渲染栈做自定义 codeSplitting 分组/拆分（原因同 apps/webview/vite.config.ts：
    // streamdown 在模块顶层求值 `{ ...defaultSchema.protocols }`，拆分会破坏初始化顺序）。
  },
});
