export const DEFAULT_HUB_HOST = '127.0.0.1';
export const DEFAULT_HUB_PORT = 43919;

/**
 * Deterministic Chrome MV3 extension ID derived from the RSA public key in
 * packages/extension/manifest.json ("key" field) for local unpacked installs.
 */
export const FIXED_EXTENSION_ID = 'omooegcalbfmdkdcdekgpemadmbbancf';

/**
 * Chrome Web Store published extension ID.
 */
export const CWS_EXTENSION_ID = 'lbcjjnfgjlalhapkgekgmicbamlnggan';

export const ALLOWED_EXTENSION_ORIGIN = `chrome-extension://${FIXED_EXTENSION_ID}`;

/**
 * Build the set of allowed chrome-extension:// origins (local unpacked ID,
 * Chrome Web Store ID, plus optional NYA_EXTRA_EXTENSION_IDS env overrides).
 */
export function getAllowedExtensionOrigins(extraIds: readonly string[] = []): Set<string> {
  const ids = [FIXED_EXTENSION_ID, CWS_EXTENSION_ID, ...extraIds];
  const origins = new Set<string>();
  for (const raw of ids) {
    const id = raw.trim().toLowerCase();
    if (/^[a-p]{32}$/.test(id)) {
      origins.add(`chrome-extension://${id}`);
    }
  }
  return origins;
}

/** WebSocket heartbeat interval to keep MV3 Service Worker alive (Chrome 116+). */
export const WS_HEARTBEAT_INTERVAL_MS = 20_000;

/** Server considers a connection dead after missing this many ms of pong/traffic. */
export const WS_HEARTBEAT_TIMEOUT_MS = 50_000;

/** chrome.alarms fallback reconnect period (in minutes). */
export const RECONNECT_ALARM_NAME = 'nya-bridge-reconnect';
export const RECONNECT_ALARM_PERIOD_MIN = 0.5;

/** Default RPC request timeout when forwarding to extension. */
export const DEFAULT_RPC_TIMEOUT_MS = 30_000;

/** Default wait_for action timeout. */
export const DEFAULT_WAIT_TIMEOUT_MS = 5_000;

/** Pairing code expiry (10 minutes). */
export const PAIRING_CODE_TTL_MS = 10 * 60_000;

/** Hub idle shutdown timeout when 0 extensions and 0 MCP shims are connected (0 = disabled). */
export const DEFAULT_HUB_IDLE_SHUTDOWN_MS = 30 * 60_000;

/** Protocol version between extension, Hub, and MCP Shim. */
export const PROTOCOL_VERSION = 1;

/** Hub data directory name under ~/.gemini/. */
export const DATA_DIR_NAME = 'nya-browser-bridge';

/** MCP server & plugin identifier. */
export const PLUGIN_NAME = 'nya-browser-bridge';

/** Maximum buffered diagnostics entries per tab. */
export const MAX_DIAGNOSTICS_PER_TAB = 200;

/** Default protected (high-sensitivity) domain patterns. */
export const DEFAULT_BLOCKED_DOMAINS: readonly string[] = [
  '*.paypal.com',
  'paypal.com',
  '*.stripe.com',
  'checkout.stripe.com',
  '*.alipay.com',
  'alipay.com',
  '*.tenpay.com',
  'pay.weixin.qq.com',
  '*.1password.com',
  '1password.com',
  'vault.bitwarden.com',
  '*.bitwarden.com',
  '*.lastpass.com',
  'lastpass.com',
  '*.dashlane.com',
  '*.chase.com',
  '*.bankofamerica.com',
  '*.wellsfargo.com',
  '*.icbc.com.cn',
  '*.cmbchina.com',
  '*.ccb.com',
  '*.boc.cn',
  '*.abchina.com',
];

/** Protocols that are always blocked regardless of user domain rules. */
export const BLOCKED_PROTOCOLS: readonly string[] = [
  'chrome:',
  'chrome-extension:',
  'edge:',
  'brave:',
  'about:',
  'file:',
  'javascript:',
  'data:',
  'vbscript:',
  'view-source:',
  'devtools:',
];
