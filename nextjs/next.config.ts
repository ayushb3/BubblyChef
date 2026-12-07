import type { NextConfig } from "next";
import { withSentryConfig } from "@sentry/nextjs/config";

const nextConfig: NextConfig = {
  // Note: Vercel's 4.5MB API route body limit is handled client-side in
  // src/lib/api/scan.ts (compressImage) — not via serverActions.bodySizeLimit,
  // which only applies to Server Actions, not API route handlers.

  // The service worker (public/sw.js) must never be served from an HTTP cache,
  // or a fix to it could take a day to reach phones.
  async headers() {
    return [
      {
        source: "/sw.js",
        headers: [
          { key: "Content-Type", value: "application/javascript; charset=utf-8" },
          { key: "Cache-Control", value: "no-cache, no-store, must-revalidate" },
        ],
      },
    ];
  },
};

// Sentry's build plugin only uploads source maps (readable stack traces). It
// runs only when SENTRY_AUTH_TOKEN is set, so builds without Sentry keys are
// unchanged. Runtime error reporting needs only NEXT_PUBLIC_SENTRY_DSN (see
// src/instrumentation*.ts and docs/analytics-events.md).
export default process.env.SENTRY_AUTH_TOKEN
  ? withSentryConfig(nextConfig, {
      org: process.env.SENTRY_ORG,
      project: process.env.SENTRY_PROJECT,
      authToken: process.env.SENTRY_AUTH_TOKEN,
      silent: !process.env.CI,
    })
  : nextConfig;
