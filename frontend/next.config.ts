import path from "node:path";
import type { NextConfig } from "next";

const isStaticExport = process.env.NEXT_STATIC_EXPORT === "1";

const nextConfig: NextConfig = {
  ...(isStaticExport ? { output: "export" } : {}),
  poweredByHeader: false,
  images: {
    unoptimized: true,
  },
  turbopack: {
    root: path.resolve(__dirname),
  },
  ...(process.env.VERCEL || process.env.CI ? {} : { experimental: { cpus: 1 } }),
  // Next.js static export does not support runtime headers(); headers are served via
  // vercel.json (Vercel), public/_headers (Cloudflare Pages), or the host proxy.
  ...(isStaticExport
    ? {}
    : {
        async headers() {
          return [
            {
              source: "/(.*)",
              headers: [
                {
                  key: "X-Content-Type-Options",
                  value: "nosniff",
                },
                {
                  key: "X-Frame-Options",
                  value: "DENY",
                },
                {
                  key: "Referrer-Policy",
                  value: "strict-origin-when-cross-origin",
                },
                {
                  key: "Permissions-Policy",
                  value: "camera=(), microphone=(), geolocation=()",
                },
                {
                  key: "X-DNS-Prefetch-Control",
                  value: "off",
                },
              ],
            },
          ];
        },
      }),
};

export default nextConfig;
