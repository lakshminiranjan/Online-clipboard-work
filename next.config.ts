import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Fully static/client-only: no API routes, no server storage.
  reactStrictMode: true,
};

export default nextConfig;
