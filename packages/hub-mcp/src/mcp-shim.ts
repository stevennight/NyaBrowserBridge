import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { WebSocket } from 'ws';
import { z } from 'zod';
import {
  DEFAULT_HUB_HOST,
  DEFAULT_HUB_PORT,
  PLUGIN_NAME,
  PROTOCOL_VERSION,
  type HubToShimMessage,
  type HubToolMethod,
  type ScreenshotResult,
  type ShimToHubMessage,
  type SnapshotResult,
} from '@nya/shared';
import { HubStore, getDefaultDataDir } from './store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SHIM_VERSION = '0.1.0';

function checkHubHealth(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const req = http.get(
      { host, port, path: '/healthz', timeout: 1_500 },
      (res) => {
        let body = '';
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => {
          if (res.statusCode !== 200) {
            resolve(false);
            return;
          }
          try {
            const parsed = JSON.parse(body) as { ok?: boolean; name?: string };
            resolve(parsed.ok === true && parsed.name === PLUGIN_NAME);
          } catch {
            resolve(false);
          }
        });
      }
    );
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
  });
}

function resolveDaemonScript(): string {
  const candidates = [
    path.join(__dirname, 'hub-daemon.mjs'),
    path.join(__dirname, 'hub-daemon.js'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error(`Could not locate hub-daemon script near ${__dirname}`);
}

async function ensureHubRunning(host: string, port: number, dataDir: string): Promise<void> {
  if (await checkHubHealth(host, port)) return;

  const daemonScript = resolveDaemonScript();
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const logFd = fs.openSync(path.join(dataDir, 'hub.log'), 'a', 0o600);

  const child = spawn(process.execPath, [daemonScript], {
    detached: true,
    stdio: ['ignore', logFd, logFd],
    env: {
      ...process.env,
      NYA_BRIDGE_HOST: host,
      NYA_BRIDGE_PORT: String(port),
      NYA_BRIDGE_DATA_DIR: dataDir,
    },
  });
  child.unref();
  fs.closeSync(logFd);

  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    if (await checkHubHealth(host, port)) return;
    await new Promise((r) => setTimeout(r, 150));
  }

  throw new Error(
    `Timed out waiting for NyaBrowserBridge Hub on ${host}:${port}. Check ${path.join(dataDir, 'hub.log')}.`
  );
}

class HubClient {
  private ws?: WebSocket;
  private connectPromise?: Promise<void>;
  private readonly pending = new Map<
    string,
    { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }
  >();
  private readonly clientId = `shim-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;

  constructor(
    private readonly host: string,
    private readonly port: number,
    private readonly dataDir: string
  ) {}

  private async ensureConnected(): Promise<WebSocket> {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      return this.ws;
    }
    if (!this.connectPromise) {
      this.connectPromise = this.connect().finally(() => {
        this.connectPromise = undefined;
      });
    }
    await this.connectPromise;
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error('Failed to connect to NyaBrowserBridge Hub');
    }
    return this.ws;
  }

  private async connect(): Promise<void> {
    await ensureHubRunning(this.host, this.port, this.dataDir);
    const store = new HubStore(this.dataDir);
    const secret = store.getHubSecret();

    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(`ws://${this.host}:${this.port}/shim`);
      let settled = false;

      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        if (err) reject(err);
        else resolve();
      };

      ws.once('open', () => {
        const authMsg: ShimToHubMessage = {
          type: 'shim:auth',
          protocolVersion: PROTOCOL_VERSION,
          secret,
          clientId: this.clientId,
        };
        ws.send(JSON.stringify(authMsg));
      });

      ws.on('message', (raw) => {
        let msg: HubToShimMessage;
        try {
          msg = JSON.parse(raw.toString('utf8')) as HubToShimMessage;
        } catch {
          return;
        }

        if (msg.type === 'hub:auth_ok') {
          this.ws = ws;
          finish();
          return;
        }
        if (msg.type === 'hub:ping') {
          ws.send(JSON.stringify({ type: 'shim:pong', ts: msg.ts } satisfies ShimToHubMessage));
          return;
        }
        if (msg.type === 'hub:rpc_response') {
          const item = this.pending.get(msg.id);
          if (item) {
            clearTimeout(item.timer);
            this.pending.delete(msg.id);
            if (msg.ok) item.resolve(msg.result);
            else item.reject(new Error(msg.error || 'Hub RPC failed'));
          }
          return;
        }
        if (msg.type === 'hub:error' && !settled) {
          finish(new Error(msg.message));
        }
      });

      ws.once('error', (err) => finish(err instanceof Error ? err : new Error(String(err))));

      ws.on('close', () => {
        if (this.ws === ws) this.ws = undefined;
        for (const [id, item] of this.pending) {
          clearTimeout(item.timer);
          item.reject(new Error('Disconnected from NyaBrowserBridge Hub'));
          this.pending.delete(id);
        }
        if (!settled) finish(new Error('Hub connection closed during handshake'));
      });
    });
  }

  async call<T = unknown>(
    method: HubToolMethod,
    params: Record<string, unknown>,
    timeoutMs = 200_000
  ): Promise<T> {
    const ws = await this.ensureConnected();
    const id = crypto.randomUUID();
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Tool "${method}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();

      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
      });

      ws.send(JSON.stringify({ type: 'shim:rpc_request', id, method, params } satisfies ShimToHubMessage));
    });
  }

  close(): void {
    try {
      this.ws?.close();
    } catch {
      // ignore
    }
  }
}

const batchActionSchema = z.object({
  op: z.enum([
    'navigate',
    'click',
    'fill',
    'select',
    'press',
    'scroll',
    'wait_for',
    'hover',
    'check',
    'uncheck',
    'clear',
    'sleep',
  ]),
  ref: z.number().int().positive().optional(),
  selector: z.string().optional(),
  text: z.string().optional(),
  exact: z.boolean().optional(),
  placeholder: z.string().optional(),
  role: z.string().optional(),
  label: z.string().optional(),
  index: z.number().int().nonnegative().optional(),
  value: z.string().optional(),
  url: z.string().optional(),
  key: z.string().optional(),
  direction: z.enum(['up', 'down', 'left', 'right']).optional(),
  amount: z.number().optional(),
  timeoutMs: z.number().int().positive().optional(),
  ms: z.number().int().nonnegative().optional(),
  hidden: z.boolean().optional(),
});

function formatJson(data: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] };
}

function formatError(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  return { content: [{ type: 'text' as const, text: `Error: ${message}` }], isError: true };
}

async function main(): Promise<void> {
  const host = process.env.NYA_BRIDGE_HOST || DEFAULT_HUB_HOST;
  const port = Number(process.env.NYA_BRIDGE_PORT || DEFAULT_HUB_PORT);
  const dataDir = getDefaultDataDir();

  const hub = new HubClient(host, port, dataDir);

  const server = new McpServer({
    name: PLUGIN_NAME,
    version: SHIM_VERSION,
  });

  server.tool(
    'nya_profiles',
    'List online, pending, or offline external browser profiles (Chrome/Edge/Brave), or set default/rename/revoke a profile.',
    {
      action: z.enum(['list', 'set_default', 'rename', 'revoke']).optional(),
      profile: z.string().optional().describe('Profile alias or profileId'),
      alias: z.string().optional().describe('New alias (for rename)'),
      includeOffline: z.boolean().optional().describe('Include previously paired offline profiles'),
    },
    async (params) => {
      try {
        return formatJson(await hub.call('nya_profiles', params));
      } catch (err) {
        return formatError(err);
      }
    }
  );

  server.tool(
    'nya_pair',
    'Approve a newly connected external browser profile awaiting pairing. Pass the 6-digit code shown in the extension popup, or omit when only one profile is pending.',
    {
      code: z.string().optional().describe('6-digit pairing code shown in the extension popup'),
      profileId: z.string().optional().describe('Pending profileId'),
      alias: z.string().optional().describe('Friendly alias to assign (e.g. "admin", "buyer")'),
    },
    async (params) => {
      try {
        return formatJson(await hub.call('nya_pair', params));
      } catch (err) {
        return formatError(err);
      }
    }
  );

  server.tool(
    'nya_tabs',
    'List tabs across one or all connected external browsers, or create, activate, detach, or close a tab.',
    {
      action: z.enum(['list', 'create', 'activate', 'close', 'detach']).optional(),
      profile: z.string().optional().describe('Target browser profile alias or ID'),
      tabId: z.number().int().optional().describe('Target tab ID'),
      url: z.string().optional().describe('URL to open when action is "create"'),
      active: z.boolean().optional().describe('Whether to focus the new tab (default true)'),
    },
    async (params) => {
      try {
        return formatJson(await hub.call('nya_tabs', params));
      } catch (err) {
        return formatError(err);
      }
    }
  );

  server.tool(
    'nya_snapshot',
    'Capture a compact interactive element snapshot of a tab (returns snapshotId and [1]..[N] refs). Prefer this over screenshots for speed and low token usage.',
    {
      profile: z.string().optional().describe('Target browser profile alias or ID'),
      tabId: z.number().int().optional().describe('Target tab ID (defaults to active tab)'),
      scopeSelector: z.string().optional().describe('Optional CSS selector to scope snapshot (e.g. "dialog", ".order-table")'),
      maxElements: z.number().int().positive().max(500).optional(),
      includeAllFrames: z.boolean().optional().describe('Include accessible same-origin iframes (default true)'),
    },
    async (params) => {
      try {
        const snap = await hub.call<SnapshotResult>('nya_snapshot', params);
        return { content: [{ type: 'text' as const, text: snap.text }] };
      } catch (err) {
        return formatError(err);
      }
    }
  );

  server.tool(
    'nya_batch',
    'Execute multiple browser actions in a single call (navigate, click, fill, select, press, scroll, wait_for, hover, check, uncheck, clear, sleep). Supports both snapshot ref numbers and semantic/CSS locators (selector, text, placeholder, role, label). Stops on first failure and returns currentSnapshot.',
    {
      profile: z.string().optional().describe('Target browser profile alias or ID'),
      tabId: z.number().int().optional().describe('Target tab ID'),
      snapshotId: z.string().optional().describe('Snapshot ID for staleness protection when using ref numbers'),
      actions: z.array(batchActionSchema).min(1).max(50),
      returnSnapshot: z.boolean().optional().describe('Return fresh compact snapshot after batch finishes'),
      scopeSelector: z.string().optional().describe('Optional scope selector for returned snapshot'),
    },
    async (params) => {
      try {
        return formatJson(await hub.call('nya_batch', params));
      } catch (err) {
        return formatError(err);
      }
    }
  );

  server.tool(
    'nya_screenshot',
    'Capture a screenshot of the visible viewport, an element, or full page (use only for visual checks or debugging; prefer nya_snapshot for interaction).',
    {
      profile: z.string().optional(),
      tabId: z.number().int().optional(),
      selector: z.string().optional(),
      ref: z.number().int().positive().optional(),
      fullPage: z.boolean().optional(),
      format: z.enum(['png', 'jpeg']).optional(),
      quality: z.number().int().min(10).max(100).optional(),
    },
    async (params) => {
      try {
        const shot = await hub.call<ScreenshotResult>('nya_screenshot', params);
        return {
          content: [
            {
              type: 'image' as const,
              data: shot.base64,
              mimeType: shot.mimeType,
            },
          ],
        };
      } catch (err) {
        return formatError(err);
      }
    }
  );

  server.tool(
    'nya_eval',
    'Evaluate a JavaScript expression in the page MAIN world (bypasses strict CSP eval restrictions) and return the serializable result.',
    {
      profile: z.string().optional(),
      tabId: z.number().int().optional(),
      expression: z.string().describe('JS expression or IIFE returning a JSON-serializable value'),
      awaitPromise: z.boolean().optional(),
      useCdp: z.boolean().optional(),
    },
    async (params) => {
      try {
        return formatJson(await hub.call('nya_eval', params));
      } catch (err) {
        return formatError(err);
      }
    }
  );

  server.tool(
    'nya_diagnostics',
    'Read recent console messages and network requests (4xx/5xx/CORS by default, or all with includeAllRequests: true). Pass attachCdp: true on the first call to enable capture. To inspect full request/response headers and body on-demand without bloating context, pass the requestId returned in a previous summary.',
    {
      profile: z.string().optional(),
      tabId: z.number().int().optional(),
      attachCdp: z.boolean().optional().describe('Attach CDP debugger to begin capturing network/console events'),
      clear: z.boolean().optional().describe('Clear buffered console and network logs after reading'),
      levels: z.array(z.enum(['log', 'info', 'warn', 'error', 'debug'])).optional(),
      includeAllRequests: z.boolean().optional().describe('Also include 2xx/3xx successful requests (default false)'),
      urlFilter: z.string().optional().describe('Case-insensitive substring filter on request URL'),
      resourceTypes: z.array(z.string()).optional().describe('Filter by CDP resourceType, e.g. ["XHR", "Fetch"]'),
      requestId: z.string().optional().describe('Fetch full headers + request/response body for a single requestId (on-demand)'),
      includeBodies: z.boolean().optional().describe('Include cached request/response bodies inline in the list (default false)'),
      maxBodyChars: z.number().int().min(256).max(32000).optional().describe('Max characters per body (default 8000 for requestId, 4000 for list)'),
      limit: z.number().int().min(1).max(200).optional().describe('Max console/network items returned (default 50)'),
    },
    async (params) => {
      try {
        return formatJson(await hub.call('nya_diagnostics', params));
      } catch (err) {
        return formatError(err);
      }
    }
  );

  server.tool(
    'nya_upload',
    'Attach one or more local files to an <input type="file"> element using on-demand CDP (DOM.setFileInputFiles).',
    {
      profile: z.string().optional(),
      tabId: z.number().int().optional(),
      selector: z.string().optional().describe('CSS selector for the file input'),
      ref: z.number().int().positive().optional().describe('Snapshot ref for the file input'),
      files: z.array(z.string()).min(1).describe('Local absolute file paths'),
    },
    async (params) => {
      try {
        return formatJson(await hub.call('nya_upload', params));
      } catch (err) {
        return formatError(err);
      }
    }
  );

  server.tool(
    'nya_takeover',
    'Pause automation and ask the user to manually complete a sensitive step (login, 2FA, CAPTCHA, payment). Highlights the tab and waits until the user clicks Resume.',
    {
      profile: z.string().optional(),
      tabId: z.number().int().optional(),
      reason: z.string().describe('Short reason shown to the user (e.g. "Complete 2FA verification")'),
      instructions: z.string().optional().describe('Optional step-by-step instructions'),
      timeoutMs: z.number().int().positive().optional().describe('Max wait time in ms (default 300000)'),
      returnSnapshot: z.boolean().optional().describe('Return fresh snapshot after user resumes (default true)'),
    },
    async (params) => {
      try {
        const timeout = (params.timeoutMs ?? 300_000) + 15_000;
        return formatJson(await hub.call('nya_takeover', params, timeout));
      } catch (err) {
        return formatError(err);
      }
    }
  );

  const transport = new StdioServerTransport();
  await server.connect(transport);

  process.once('SIGINT', () => {
    hub.close();
    process.exit(0);
  });
  process.once('SIGTERM', () => {
    hub.close();
    process.exit(0);
  });
}

void main().catch((err) => {
  console.error('NyaBrowserBridge MCP Shim fatal error:', err);
  process.exit(1);
});
