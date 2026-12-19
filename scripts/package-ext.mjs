#!/usr/bin/env node
import { execFileSync, execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const extDistDir = path.join(repoRoot, 'packages', 'extension', 'dist');
const releaseDir = path.join(repoRoot, 'release');

const skipBuild = process.argv.includes('--skip-build');
const forCws = process.argv.includes('--cws');

if (!skipBuild) {
  console.log('[package-ext] Building @nya/shared and @nya/extension...');
  execSync('npm run build -w @nya/shared && npm run build -w @nya/extension', {
    cwd: repoRoot,
    stdio: 'inherit',
  });
}

const manifestPath = path.join(extDistDir, 'manifest.json');
if (!fs.existsSync(manifestPath)) {
  console.error(`[package-ext] Missing ${manifestPath}`);
  process.exit(1);
}

const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
const version = manifest.version || '0.1.0';
fs.mkdirSync(releaseDir, { recursive: true });

let packageSourceDir = extDistDir;
let tempCwsDir = null;

if (forCws) {
  tempCwsDir = path.join(releaseDir, `.cws-staging-${Date.now()}`);
  fs.cpSync(extDistDir, tempCwsDir, { recursive: true });
  const cwsManifestPath = path.join(tempCwsDir, 'manifest.json');
  const cwsManifest = JSON.parse(fs.readFileSync(cwsManifestPath, 'utf8'));
  // Chrome Web Store manages extension keys/IDs itself and rejects manifest "key".
  delete cwsManifest.key;
  fs.writeFileSync(cwsManifestPath, JSON.stringify(cwsManifest, null, 2) + '\n', 'utf8');
  packageSourceDir = tempCwsDir;
}

const zipName = forCws
  ? `nya-browser-bridge-ext-v${version}-cws.zip`
  : `nya-browser-bridge-ext-v${version}.zip`;
const zipPath = path.join(releaseDir, zipName);
fs.rmSync(zipPath, { force: true });

try {
  execFileSync('zip', ['-r', '-q', zipPath, '.'], { cwd: packageSourceDir, stdio: 'inherit' });
} catch (err) {
  console.error(
    '[package-ext] Failed to invoke `zip` CLI. Ensure `zip` is installed (or zip packages/extension/dist manually).'
  );
  process.exit(1);
} finally {
  if (tempCwsDir) {
    fs.rmSync(tempCwsDir, { recursive: true, force: true });
  }
}

const stat = fs.statSync(zipPath);
console.log(
  `✓ Packaged ${forCws ? 'Chrome Web Store ' : ''}extension: ${zipPath} (${(stat.size / 1024).toFixed(1)} KB)`
);
