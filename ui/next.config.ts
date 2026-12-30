import type { NextConfig } from "next";
import path from 'node:path';
import { randomUUID } from 'node:crypto';

// Next inlines config.env in both bundles and route handlers at build time.
const candidate = process.env.VERCEL_GIT_COMMIT_SHA ?? process.env.FTOWN_BUILD_ID;
const buildId = candidate && /^[A-Za-z0-9._-]{1,100}$/.test(candidate) ? candidate : randomUUID();

const permissions = (camera: string) => ({ key: "Permissions-Policy", value: `camera=${camera}, microphone=(), geolocation=()` });
const baseHeaders = [
  { key: "X-Frame-Options", value: "DENY" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Content-Security-Policy", value: "frame-ancestors 'none'; base-uri 'none'; object-src 'none'" },
];

const nextConfig: NextConfig = {
  output: "standalone",
  env: { FTOWN_UI_BUILD_ID: buildId },
  // A phone paints nothing, and WebKit runs no script, while a stylesheet is on its way. On a connection that died
  // right after the page arrived that is a dark screen, so the styles come with the page.
  experimental: { inlineCss: true },
  // The page reads its own scripts while it is built, to list what is in them. The server does not need them for that,
  // and never what only the build needs. scripts/function-size.mjs is red if something of it comes along.
  outputFileTracingExcludes: { '/workspace/connect': ['.next/static/**', '.next/cache/**', '.next/trace', '.next/types/**', '.next/diagnostics/**'] },
  webpack(config, { dir }) {
    // What webpack kept from an older build also depends on the paths in tsconfig.json, and Next does not say so. The host
    // keeps it between releases: a path that was changed there stayed the old one, and the page carried zod twice.
    if (config.cache?.buildDependencies) config.cache.buildDependencies.tsconfig = [path.join(dir, 'tsconfig.json')];
    // NodeNext shared sources name their emitted .js modules; Next bundles the
    // original TypeScript rather than the bridge's generated output.
    config.resolve.extensionAlias = {
      ...config.resolve.extensionAlias,
      '.js': ['.ts', '.tsx', '.js'],
      '.mjs': ['.mts', '.mjs'],
      '.cjs': ['.cts', '.cjs'],
    };
    config.resolve.alias['@hpke/core'] = path.join(path.dirname(require.resolve('@hpke/core/package.json')), 'esm/mod.js');
    config.resolve.alias['@hpke/common'] = path.join(path.dirname(require.resolve('@hpke/common/package.json')), 'esm/mod.js');
    // Shared bridge schemas must resolve from this independently installed app.
    config.resolve.alias['centrifuge$'] = require.resolve('centrifuge');
    config.resolve.alias['zod$'] = path.join(path.dirname(require.resolve('zod/package.json')), 'index.js');
    return config;
  },
  async rewrites() {
    return {
      beforeFiles: process.env.NEXT_PUBLIC_SOLO === "1" ? [
        { source: "/sw.js", destination: "/solo-sw.js" },
        { source: "/manifest.json", destination: "/solo-manifest.json" },
      ] : [],
      afterFiles: [],
      fallback: [],
    };
  },
  async headers() {
    return [
      // Only the device invitation page may use the camera, for same-origin QR scanning.
      { source: "/((?!workspace/connect/?$).*)", headers: [...baseHeaders, permissions("()")] },
      { source: "/workspace/connect", headers: [...baseHeaders, permissions("(self)")] },
    ];
  },
};

export default nextConfig;

