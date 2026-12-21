import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  transpilePackages: ["@engram/core"],
  // Standalone output supports self-hosted / Docker APP=web builds.
  output: "standalone",
};

export default nextConfig;
