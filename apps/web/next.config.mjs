import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

/** @type {import('next').NextConfig} */
const nextConfig = {
  // Served at `/` on the same origin as core (Caddy routes core paths first).
  // `sharp` (LGPL libvips) is not used: images are served as-is.
  images: { unoptimized: true },
  output: 'standalone',
  // Monorepo: trace workspace packages from the repo root.
  outputFileTracingRoot: path.join(here, '../..'),
};

export default nextConfig;
