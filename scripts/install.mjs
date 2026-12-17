#!/usr/bin/env node
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const pluginName = 'nya-browser-bridge';
const targetDir = path.join(os.homedir(), '.gemini', 'config', 'plugins', pluginName);

const skipBuild = process.argv.includes('--skip-build');

if (!skipBuild) {
  console.log('[install] Building workspace packages...');
  execSync('npm run build', { cwd: repoRoot, stdio: 'inherit' });
}

const bundleDir = path.join(repoRoot, 'packages', 'hub-mcp', 'dist', 'bundle');
const extDistDir = path.join(repoRoot, 'packages', 'extension', 'dist');
const pluginSrcDir = path.join(repoRoot, 'plugin');

for (const required of [
  path.join(bundleDir, 'hub-daemon.mjs'),
  path.join(bundleDir, 'mcp-shim.mjs'),
  path.join(extDistDir, 'manifest.json'),
  path.join(pluginSrcDir, 'plugin.json'),
]) {
  if (!fs.existsSync(required)) {
    console.error(`[install] Missing build artifact: ${required}`);
    process.exit(1);
  }
}

console.log(`[install] Syncing plugin to ${targetDir}`);
fs.mkdirSync(targetDir, { recursive: true });

// Copy plugin template files (excluding mcp_config.json which is rendered below).
for (const entry of ['plugin.json', 'assets', 'agents', 'skills', 'rules']) {
  const src = path.join(pluginSrcDir, entry);
  const dst = path.join(targetDir, entry);
  if (!fs.existsSync(src)) continue;
  fs.rmSync(dst, { recursive: true, force: true });
  fs.cpSync(src, dst, { recursive: true });
}

// Copy self-contained hub-daemon and mcp-shim bundles.
const binDir = path.join(targetDir, 'bin');
fs.rmSync(binDir, { recursive: true, force: true });
fs.mkdirSync(binDir, { recursive: true });
fs.copyFileSync(path.join(bundleDir, 'hub-daemon.mjs'), path.join(binDir, 'hub-daemon.mjs'));
fs.copyFileSync(path.join(bundleDir, 'mcp-shim.mjs'), path.join(binDir, 'mcp-shim.mjs'));

// Copy built MV3 extension for convenient "Load unpacked" loading in Chrome/Edge/Brave.
const extTargetDir = path.join(targetDir, 'extension');
fs.rmSync(extTargetDir, { recursive: true, force: true });
fs.cpSync(extDistDir, extTargetDir, { recursive: true });

// Render mcp_config.json with absolute path to mcp-shim.mjs.
const mcpShimPath = path.join(binDir, 'mcp-shim.mjs');
const mcpTemplate = fs.readFileSync(path.join(pluginSrcDir, 'mcp_config.json'), 'utf8');
const mcpRendered = JSON.parse(mcpTemplate);
mcpRendered.mcpServers['nya-browser-bridge'].args = [mcpShimPath];
fs.writeFileSync(
  path.join(targetDir, 'mcp_config.json'),
  JSON.stringify(mcpRendered, null, 2) + '\n',
  'utf8'
);

// NOTE: Never modify ~/.gemini/config/config.json directly (per Antigravity security rules).

console.log('');
console.log('✓ NyaBrowserBridge plugin installed successfully!');
console.log(`  Plugin dir : ${targetDir}`);
console.log(`  Extension  : ${extTargetDir}`);
console.log('');
console.log('Next steps:');
console.log('  1. Open Chrome / Edge / Brave -> chrome://extensions -> Enable Developer Mode');
console.log(`  2. Click "Load unpacked" and select: ${extTargetDir}`);
console.log('  3. Manage/enable the plugin in Antigravity: customization://nya-browser-bridge');
console.log('  4. Open the extension popup and pair using the 6-digit code in Antigravity.');
