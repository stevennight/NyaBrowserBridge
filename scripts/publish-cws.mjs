#!/usr/bin/env node
/**
 * Upload (and optionally submit for review) the packaged Chrome Web Store zip
 * via Chrome Web Store API v2 + Google Service Account JWT authentication.
 *
 * Required environment variables:
 *   CWS_SERVICE_ACCOUNT_JSON  - Google Cloud service account key JSON (the service
 *                               account email must be added in CWS Developer Dashboard -> Account)
 *
 * Optional environment variables (default to NyaBrowserBridge's IDs):
 *   CWS_PUBLISHER_ID          - Chrome Web Store publisher UUID
 *   CWS_ITEM_ID               - 32-char Chrome Web Store item ID
 *
 * Optional CLI flags:
 *   --zip <path>              - Path to the CWS zip (defaults to release/nya-browser-bridge-ext-v<ver>-cws.zip)
 *   --publish                 - Also submit the uploaded package for review (default: upload draft only)
 *   --publish-type <type>     - DEFAULT_PUBLISH | STAGED_PUBLISH (default: DEFAULT_PUBLISH)
 */
import { createSign } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

const DEFAULT_PUBLISHER_ID = '4f367267-78e9-4825-afdf-51e54b818202';
const DEFAULT_ITEM_ID = 'lbcjjnfgjlalhapkgekgmicbamlnggan';
const CWS_SCOPE = 'https://www.googleapis.com/auth/chromewebstore';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function parseArgs(argv) {
  const args = { zip: null, publish: false, publishType: 'DEFAULT_PUBLISH' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--zip' && argv[i + 1]) {
      args.zip = argv[++i];
    } else if (a === '--publish') {
      args.publish = true;
    } else if (a === '--publish-type' && argv[i + 1]) {
      args.publishType = argv[++i];
    }
  }
  return args;
}

async function callJson(label, url, init) {
  const res = await fetch(url, init);
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`${label} failed (HTTP ${res.status}): ${text.slice(0, 2000)}`);
  }
  return text ? JSON.parse(text) : {};
}

async function fetchServiceAccountToken(keyJson) {
  const key = JSON.parse(keyJson);
  if (!key.client_email || !key.private_key) {
    throw new Error('CWS_SERVICE_ACCOUNT_JSON is missing client_email or private_key.');
  }
  const tokenUri = key.token_uri || 'https://oauth2.googleapis.com/token';
  const b64 = (v) =>
    Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', typ: 'JWT' };
  const claims = {
    iss: key.client_email,
    scope: CWS_SCOPE,
    aud: tokenUri,
    iat: now,
    exp: now + 3600,
  };
  const unsigned = `${b64(header)}.${b64(claims)}`;
  const signature = createSign('RSA-SHA256')
    .update(unsigned)
    .sign(key.private_key)
    .toString('base64url');

  const body = new URLSearchParams({
    grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
    assertion: `${unsigned}.${signature}`,
  });

  const json = await callJson('Google OAuth JWT exchange', tokenUri, {
    method: 'POST',
    body,
  });
  if (!json.access_token) {
    throw new Error(`Google token endpoint returned no access_token: ${JSON.stringify(json)}`);
  }
  return json.access_token;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const keyJson = process.env.CWS_SERVICE_ACCOUNT_JSON?.trim();
  const publisherId = process.env.CWS_PUBLISHER_ID?.trim() || DEFAULT_PUBLISHER_ID;
  const itemId = process.env.CWS_ITEM_ID?.trim() || DEFAULT_ITEM_ID;

  if (!keyJson) {
    console.error('[publish-cws] Missing required environment variable: CWS_SERVICE_ACCOUNT_JSON');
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
  const resourceName = `publishers/${encodeURIComponent(publisherId)}/items/${encodeURIComponent(itemId)}`;
  console.log(
    `[publish-cws] Uploading ${path.basename(zipPath)} (${(zipBuffer.length / 1024).toFixed(1)} KB) to ${resourceName}...`
  );

  const accessToken = await fetchServiceAccountToken(keyJson);
  const authHeaders = { Authorization: `Bearer ${accessToken}` };

  const uploadRes = await callJson(
    'Chrome Web Store upload (v2)',
    `https://chromewebstore.googleapis.com/upload/v2/${resourceName}:upload`,
    {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/zip' },
      body: zipBuffer,
    }
  );

  let uploadState = uploadRes.uploadState ?? '';
  console.log(
    `[publish-cws] Upload response: crxVersion=${uploadRes.crxVersion ?? 'n/a'} state=${uploadState}`
  );

  for (let i = 0; /IN_PROGRESS/.test(uploadState); i++) {
    if (i >= 60) {
      throw new Error('Chrome Web Store async upload still in progress after 5 minutes.');
    }
    await sleep(5000);
    const statusRes = await callJson(
      'Chrome Web Store fetchStatus (v2)',
      `https://chromewebstore.googleapis.com/v2/${resourceName}:fetchStatus`,
      { headers: authHeaders }
    );
    uploadState = statusRes.lastAsyncUploadState ?? '';
    console.log(`[publish-cws] Poll #${i + 1}: lastAsyncUploadState=${uploadState}`);
  }

  if (!/SUCCEEDED/.test(uploadState)) {
    throw new Error(`Chrome Web Store upload failed: ${JSON.stringify(uploadRes)} (state=${uploadState})`);
  }

  if (!args.publish) {
    console.log('[publish-cws] Uploaded as draft. Pass --publish to submit for Chrome Web Store review.');
    return;
  }

  console.log(`[publish-cws] Submitting ${resourceName} for review (publishType=${args.publishType})...`);
  const publishRes = await callJson(
    'Chrome Web Store publish (v2)',
    `https://chromewebstore.googleapis.com/v2/${resourceName}:publish`,
    {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ publishType: args.publishType }),
    }
  );
  console.log('[publish-cws] Publish result:', JSON.stringify(publishRes));
}

main().catch((err) => {
  console.error('[publish-cws] Error:', err instanceof Error ? err.message : err);
  process.exit(1);
});
