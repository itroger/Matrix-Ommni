import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  transpilePackages: [
    "@matrix-agent/client-sdk",
    "@matrix-agent/markdown-renderer",
    "@matrix-agent/shared-types",
    "streamdown",
    "@streamdown/code",
  ],
};

export default nextConfig;
