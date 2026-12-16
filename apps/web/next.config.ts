import path from 'node:path';
import type { NextConfig } from 'next';

// The npm workspace root, where node_modules and the lockfile live.
const repoRoot = path.join(import.meta.dirname, '../..');

const config: NextConfig = {
  output: 'standalone',
  outputFileTracingRoot: repoRoot,
  turbopack: { root: repoRoot },
  poweredByHeader: false,
  // Do not generate an AGENTS.md; CLAUDE.md at the repository root covers this.
  agentRules: false,
  experimental: { agentUpgrade: false },
};

export default config;
