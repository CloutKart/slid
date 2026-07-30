import type { NextConfig } from "next";

// Baseline security headers. slid holds Gmail refresh tokens and a full client
// pipeline, so it should never be framable and should leak as little context as
// possible on outbound navigation.
//
// A Content-Security-Policy is deliberately NOT here yet: Next's inline bootstrap
// needs a per-request nonce (middleware + header plumbing), and a half-done CSP
// that has to be loosened to `unsafe-inline` is worse than none.
const securityHeaders = [
  { key: "X-Frame-Options", value: "DENY" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
];

const nextConfig: NextConfig = {
  serverExternalPackages: ["pg"],
  async headers() {
    return [{ source: "/:path*", headers: securityHeaders }];
  },
};

export default nextConfig;
