#!/usr/bin/env node
/**
 * Upload (and optionally publish) the packaged Chrome Web Store zip via
 * the official Chrome Web Store Publish API v1.1.
 *
 * Required environment variables:
 *   CWS_EXTENSION_ID    - 32-char item ID from Chrome Web Store Developer Dashboard
 *   CWS_CLIENT_ID       - Google Cloud OAuth 2.0 Client ID
 *   CWS_CLIENT_SECRET   - Google Cloud OAuth 2.0 Client Secret
 *   CWS_REFRESH_TOKEN   - OAuth 2.0 Refresh Token with scope https://www.googleapis.com/auth/chromewebstore
 *
 * Optional flags:
 *   --zip <path>        - Path to the CWS zip (defaults to release/nya-browser-bridge-ext-v<ver>-cws.zip)
 *   --publish           - Also submit the uploaded package for review (default: upload draft only)
 *   --target <target>   - Publish target: default | trustedTesters (default: default)
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const args = { zip: null, publish: false, target: 'default' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--zip' && argv[i + 1]) {
      args.zip = argv[++i];
    } else if (a === '--publish') {
      args.publish = true;
    } else if (a === '--target' && argv[i + 1]) {
      args.target = argv[++i];
    }
  }
  return args;
}

async function fetchAccessToken({ clientId, clientSecret, refreshToken }) {
  const body = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    refresh_token: refreshToken,
    grant_type: 'refresh_token',
  });

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });

  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json.access_token) {
    throw new Error(`Failed to obtain OAuth access token (${res.status}): ${JSON.stringify(json)}`);
  }
  return json.access_token;
}

async function uploadZip({ extensionId, accessToken, zipBuffer }) {
  const url = `https://www.googleapis.com/upload/chromewebstore/v1.1/items/${encodeURIComponent(extensionId)}`;
  const res = await fetch(url, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'x-goog-api-version': '2',
      'Content-Type': 'application/zip',
    },
    body: zipBuffer,
  });

  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.uploadState === 'FAILURE') {
    throw new Error(`CWS upload failed (${res.status}): ${JSON.stringify(json)}`);
  }
  return json;
}

async function publishItem({ extensionId, accessToken, target }) {
  const url = `https://www.googleapis.com/chromewebstore/v1.1/items/${encodeURIComponent(extensionId)}/publish?publishTarget=${encodeURIComponent(target)}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'x-goog-api-version': '2',
      'Content-Length': '0',
    },
  });

  const json = await res.json().catch(() => ({}));
  const okStatuses = new Set(['OK', 'PENDING_REVIEW']);
  const statuses = Array.isArray(json.status) ? json.status : [];
  if (!res.ok || (statuses.length > 0 && !statuses.every((s) => okStatuses.has(s)))) {
    throw new Error(`CWS publish failed (${res.status}): ${JSON.stringify(json)}`);
  }
  return json;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const extensionId = process.env.CWS_EXTENSION_ID?.trim();
  const clientId = process.env.CWS_CLIENT_ID?.trim();
  const clientSecret = process.env.CWS_CLIENT_SECRET?.trim();
  const refreshToken = process.env.CWS_REFRESH_TOKEN?.trim();

  const missing = [
    ['CWS_EXTENSION_ID', extensionId],
    ['CWS_CLIENT_ID', clientId],
    ['CWS_CLIENT_SECRET', clientSecret],
    ['CWS_REFRESH_TOKEN', refreshToken],
  ]
    .filter(([, v]) => !v)
    .map(([k]) => k);

  if (missing.length > 0) {
    console.error(`[publish-cws] Missing required environment variables: ${missing.join(', ')}`);
    process.exit(1);
  }

  let zipPath = args.zip;
  if (!zipPath) {
    const manifest = JSON.parse(
      fs.readFileSync(path.join(repoRoot, 'packages', 'extension', 'manifest.json'), 'utf8')
    );
    zipPath = path.join(repoRoot, 'release', `nya-browser-bridge-ext-v${manifest.version}-cws.zip`);
  }
  zipPath = path.resolve(zipPath);

  if (!fs.existsSync(zipPath)) {
    console.error(`[publish-cws] Zip not found: ${zipPath}. Run \`npm run package:cws\` first.`);
    process.exit(1);
  }

  const zipBuffer = fs.readFileSync(zipPath);
  console.log(`[publish-cws] Uploading ${path.basename(zipPath)} (${(zipBuffer.length / 1024).toFixed(1)} KB) to item ${extensionId}...`);

  const accessToken = await fetchAccessToken({ clientId, clientSecret, refreshToken });
  const uploadResult = await uploadZip({ extensionId, accessToken, zipBuffer });
  console.log('[publish-cws] Upload result:', JSON.stringify(uploadResult));

  if (args.publish) {
    console.log(`[publish-cws] Submitting item ${extensionId} for publish (target=${args.target})...`);
    const publishResult = await publishItem({ extensionId, accessToken, target: args.target });
    console.log('[publish-cws] Publish result:', JSON.stringify(publishResult));
  } else {
    console.log('[publish-cws] Uploaded as draft. Pass --publish to submit for Chrome Web Store review.');
  }
}

main().catch((err) => {
  console.error('[publish-cws] Error:', err instanceof Error ? err.message : err);
  process.exit(1);
});
