import path from 'node:path';
import type { NextConfig } from 'next';

// The site reads docs/ and assets/ from the repository root.
const root = path.join(import.meta.dirname, '..');

const config: NextConfig = {
  output: 'export',
  outputFileTracingRoot: root,
  turbopack: { root },
};

export default config;
