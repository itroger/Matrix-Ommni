import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  transpilePackages: ["@matrix-agent/client-sdk", "@matrix-agent/shared-types"],
};

export default nextConfig;
