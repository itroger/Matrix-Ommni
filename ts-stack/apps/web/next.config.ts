import type { NextConfig } from "next";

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

const nextConfig: NextConfig = {
  transpilePackages: [
    "@matrix-agent/client-sdk",
    "@matrix-agent/markdown-renderer",
    "@matrix-agent/shared-types",
    "streamdown",
    "@streamdown/code",
    "@streamdown/math",
    "@streamdown/mermaid",
  ],
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [{ key: "Content-Security-Policy", value: MARKDOWN_IMAGE_CSP }],
      },
    ];
  },
};

export default nextConfig;
