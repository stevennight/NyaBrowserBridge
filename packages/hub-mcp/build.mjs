import * as esbuild from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.join(__dirname, 'dist');
const bundleDir = path.join(outDir, 'bundle');

fs.mkdirSync(bundleDir, { recursive: true });

const commonOptions = {
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'esm',
  sourcemap: false,
  banner: {
    js: `import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);`,
  },
};

await Promise.all([
  esbuild.build({
    ...commonOptions,
    entryPoints: [path.join(__dirname, 'src', 'hub-daemon.ts')],
    outfile: path.join(bundleDir, 'hub-daemon.mjs'),
  }),
  esbuild.build({
    ...commonOptions,
    entryPoints: [path.join(__dirname, 'src', 'mcp-shim.ts')],
    outfile: path.join(bundleDir, 'mcp-shim.mjs'),
  }),
]);

console.log('[@nya/hub-mcp] Bundled hub-daemon.mjs and mcp-shim.mjs');
