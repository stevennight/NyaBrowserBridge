import * as esbuild from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const distDir = path.join(__dirname, 'dist');
const publicDir = path.join(__dirname, 'public');

fs.rmSync(distDir, { recursive: true, force: true });
fs.mkdirSync(distDir, { recursive: true });

await Promise.all([
  esbuild.build({
    entryPoints: [path.join(__dirname, 'src', 'background.ts')],
    outfile: path.join(distDir, 'background.js'),
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'chrome116',
  }),
  esbuild.build({
    entryPoints: [path.join(__dirname, 'src', 'content.ts')],
    outfile: path.join(distDir, 'content.js'),
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'chrome116',
  }),
  esbuild.build({
    entryPoints: [path.join(__dirname, 'src', 'popup.ts')],
    outfile: path.join(distDir, 'popup.js'),
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'chrome116',
  }),
]);

fs.copyFileSync(path.join(__dirname, 'manifest.json'), path.join(distDir, 'manifest.json'));

if (fs.existsSync(publicDir)) {
  fs.cpSync(publicDir, distDir, { recursive: true });
}

console.log('[@nya/extension] Built MV3 extension into dist/');
