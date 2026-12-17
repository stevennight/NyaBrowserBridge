import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { WebSocket } from 'ws';
import {
  ALLOWED_EXTENSION_ORIGIN,
  PROTOCOL_VERSION,
  type ExtRpcMethod,
  type HubToExtMessage,
  type HubToShimMessage,
} from '@nya/shared';
import { NyaHubServer } from './hub-server.js';

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'nya-hub-test-'));
}

function httpGet(port: number, urlPath: string, headers: Record<string, string> = {}) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: urlPath, headers }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on('error', reject);
  });
}

function expectWsRejected(url: string, headers: Record<string, string> = {}): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    ws.once('unexpected-response', (_req, res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    ws.once('open', () => {
      ws.close();
      reject(new Error(`Expected WebSocket ${url} to be rejected`));
    });
    ws.once('error', () => {
      // handled by unexpected-response
    });
  });
}

interface MockExt {
  ws: WebSocket;
  messages: HubToExtMessage[];
  waitFor: <T extends HubToExtMessage['type']>(
    type: T
  ) => Promise<Extract<HubToExtMessage, { type: T }>>;
  onRpc: (handler: (method: ExtRpcMethod, params: Record<string, unknown>) => unknown) => void;
  close: () => Promise<void>;
}

async function connectMockExt(
  port: number,
  profileId: string,
  alias: string,
  token?: string
): Promise<MockExt> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ext`, {
    headers: { Origin: ALLOWED_EXTENSION_ORIGIN },
  });
  const messages: HubToExtMessage[] = [];
  const waiters: Array<(msg: HubToExtMessage) => void> = [];
  let rpcHandler: ((method: ExtRpcMethod, params: Record<string, unknown>) => unknown) | undefined;

  ws.on('message', async (raw) => {
    const msg = JSON.parse(raw.toString('utf8')) as HubToExtMessage;
    messages.push(msg);
    if (msg.type === 'hub:rpc_request' && rpcHandler) {
      try {
        const result = await rpcHandler(msg.method, msg.params);
        ws.send(JSON.stringify({ type: 'ext:rpc_response', id: msg.id, ok: true, result }));
      } catch (err) {
        ws.send(
          JSON.stringify({
            type: 'ext:rpc_response',
            id: msg.id,
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          })
        );
      }
    }
    for (let i = waiters.length - 1; i >= 0; i--) {
      waiters[i](msg);
    }
  });

  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });

  ws.send(
    JSON.stringify({
      type: 'ext:hello',
      protocolVersion: PROTOCOL_VERSION,
      profileId,
      alias,
      browser: 'chrome',
      extensionVersion: '0.1.0',
      token,
    })
  );

  return {
    ws,
    messages,
    waitFor<T extends HubToExtMessage['type']>(type: T) {
      const existing = messages.find((m) => m.type === type);
      if (existing) {
        messages.splice(messages.indexOf(existing), 1);
        return Promise.resolve(existing as Extract<HubToExtMessage, { type: T }>);
      }
      return new Promise<Extract<HubToExtMessage, { type: T }>>((resolve) => {
        const fn = (m: HubToExtMessage) => {
          if (m.type === type) {
            waiters.splice(waiters.indexOf(fn), 1);
            const idx = messages.indexOf(m);
            if (idx >= 0) messages.splice(idx, 1);
            resolve(m as unknown as Extract<HubToExtMessage, { type: T }>);
          }
        };
        waiters.push(fn);
      });
    },
    onRpc(handler) {
      rpcHandler = handler;
    },
    close() {
      return new Promise((resolve) => {
        if (ws.readyState === WebSocket.CLOSED) return resolve();
        ws.once('close', () => resolve());
        ws.close();
      });
    },
  };
}

describe('NyaHubServer', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  async function startHub() {
    const dataDir = makeTempDir();
    const hub = new NyaHubServer({ port: 0, dataDir, idleShutdownMs: 0 });
    const addr = await hub.start();
    cleanups.push(async () => {
      await hub.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    });
    return { hub, port: addr.port, dataDir };
  }

  it('serves /healthz and rejects cross-origin browser requests (CSWSH protection)', async () => {
    const { port, dataDir } = await startHub();

    // Check secure file permissions on POSIX
    const dirMode = fs.statSync(dataDir).mode & 0o777;
    assert.equal(dirMode, 0o700);
    const secretMode = fs.statSync(path.join(dataDir, 'hub-secret')).mode & 0o777;
    assert.equal(secretMode, 0o600);

    const ok = await httpGet(port, '/healthz');
    assert.equal(ok.status, 200);
    const parsed = JSON.parse(ok.body);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.name, 'nya-browser-bridge');

    const evilHttp = await httpGet(port, '/healthz', { Origin: 'https://evil.example' });
    assert.equal(evilHttp.status, 403);

    assert.equal(
      await expectWsRejected(`ws://127.0.0.1:${port}/ext`, { Origin: 'https://evil.example' }),
      403
    );
    assert.equal(
      await expectWsRejected(`ws://127.0.0.1:${port}/ext`, {
        Origin: 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      }),
      403
    );
    assert.equal(
      await expectWsRejected(`ws://127.0.0.1:${port}/shim`, { Origin: 'https://evil.example' }),
      403
    );
  });

  it('supports pairing with 6-digit code and auto-reconnect with permanent token', async () => {
    const { hub, port } = await startHub();

    const ext = await connectMockExt(port, 'prof-buyer', 'Chrome-1');
    const welcome = await ext.waitFor('hub:welcome');
    assert.equal(welcome.status, 'pending');
    assert.ok(welcome.pairingCode && /^\d{6}$/.test(welcome.pairingCode));

    // Wrong code fails
    const bad = (await hub.handleToolCall('nya_pair', { code: '000000' })) as { ok: boolean };
    assert.equal(bad.ok, false);

    // Correct code succeeds
    const pairedRes = (await hub.handleToolCall('nya_pair', {
      code: welcome.pairingCode,
      alias: 'buyer',
    })) as { ok: boolean; profile?: { alias: string } };
    assert.equal(pairedRes.ok, true);
    assert.equal(pairedRes.profile?.alias, 'buyer');

    const pairedMsg = await ext.waitFor('hub:paired');
    assert.ok(pairedMsg.token.length >= 32);
    assert.equal(pairedMsg.alias, 'buyer');
    await ext.close();

    // Reconnect using saved token -> immediately authenticated
    const ext2 = await connectMockExt(port, 'prof-buyer', 'buyer', pairedMsg.token);
    const welcome2 = await ext2.waitFor('hub:welcome');
    assert.equal(welcome2.status, 'authenticated');
    assert.equal(welcome2.alias, 'buyer');
    await ext2.close();
  });

  it('routes multi-profile requests safely by alias or tabId and refuses ambiguous requests', async () => {
    const { hub, port } = await startHub();

    const pairProfile = async (id: string, alias: string, tabId: number) => {
      const ext = await connectMockExt(port, id, alias);
      const w = await ext.waitFor('hub:welcome');
      await hub.handleToolCall('nya_pair', { code: w.pairingCode, alias });
      await ext.waitFor('hub:paired');
      ext.onRpc((method) => {
        if (method === 'tabs.list') {
          return [{ tabId, windowId: 1, url: `https://${alias}.test`, title: alias, active: true, controlled: true }];
        }
        if (method === 'tabs.create') {
          return { tabId: tabId + 1, windowId: 1, url: 'https://example.com', title: 'New', active: true, controlled: true };
        }
        if (method === 'snapshot') {
          return { snapshotId: 'snap_1', tabId, url: `https://${alias}.test`, title: alias, timestamp: Date.now(), elementCount: 0, truncated: false, text: `SNAP ${alias}` };
        }
        return {};
      });
      return ext;
    };

    const buyer = await pairProfile('p1', 'buyer', 101);
    const admin = await pairProfile('p2', 'admin', 202);
    cleanups.push(() => buyer.close(), () => admin.close());

    // List all tabs across both profiles
    const allTabs = (await hub.handleToolCall('nya_tabs', { action: 'list' })) as {
      tabs: Array<{ tabId: number; profileAlias: string }>;
    };
    assert.equal(allTabs.tabs.length, 2);

    // Ambiguous create without profile -> rejected
    await assert.rejects(
      () => hub.handleToolCall('nya_tabs', { action: 'create', url: 'https://example.com' }),
      /Multiple browsers are online/
    );

    // Explicit alias routes cleanly
    const created = (await hub.handleToolCall('nya_tabs', {
      action: 'create',
      profile: 'admin',
      url: 'https://example.com',
    })) as { tab: { tabId: number; profileAlias: string } };
    assert.equal(created.tab.profileAlias, 'admin');
    assert.equal(created.tab.tabId, 203);

    // Known tabId routes automatically without profile
    const snap = (await hub.handleToolCall('nya_snapshot', { tabId: 101 })) as {
      profileAlias: string;
      text: string;
    };
    assert.equal(snap.profileAlias, 'buyer');
    assert.equal(snap.text, 'SNAP buyer');

    // Sensitive URL in nya_batch is blocked with takeoverRequired
    const blocked = (await hub.handleToolCall('nya_batch', {
      profile: 'buyer',
      tabId: 101,
      actions: [{ op: 'navigate', url: 'https://checkout.stripe.com/c/pay' }],
    })) as { ok: boolean; takeoverRequired?: boolean };
    assert.equal(blocked.ok, false);
    assert.equal(blocked.takeoverRequired, true);
  });

  it('authenticates MCP shim via hub secret and resolves takeover & diagnostics', async () => {
    const { hub, port } = await startHub();

    const ext = await connectMockExt(port, 'p-main', 'main');
    const w = await ext.waitFor('hub:welcome');
    await hub.handleToolCall('nya_pair', { code: w.pairingCode, alias: 'main' });
    await ext.waitFor('hub:paired');
    cleanups.push(() => ext.close());

    ext.onRpc((method, params) => {
      if (method === 'diagnostics') {
        if (params.requestId === 'req-400') {
          return {
            tabId: 50,
            url: 'https://app.test',
            cdpAttached: true,
            requestDetail: {
              requestId: 'req-400',
              url: 'https://app.test/api/orders',
              method: 'POST',
              status: 400,
              requestHeaders: { 'content-type': 'application/json' },
              responseHeaders: { 'content-type': 'application/json' },
              requestBody: '{"qty":-1}',
              responseBody: '{"error":"invalid_qty"}',
              timestamp: Date.now(),
            },
          };
        }
        return { tabId: 50, url: 'https://app.test', cdpAttached: true };
      }
      if (method === 'takeover.start') {
        setTimeout(() => {
          ext.ws.send(
            JSON.stringify({
              type: 'ext:takeover_resolved',
              takeoverId: params.takeoverId,
              tabId: 50,
              resumed: true,
            })
          );
        }, 30);
        return { tabId: 50 };
      }
      if (method === 'snapshot') {
        return { snapshotId: 'snap_after', tabId: 50, url: 'https://app.test/home', title: 'Home', timestamp: Date.now(), elementCount: 0, truncated: false, text: 'HOME' };
      }
      return {};
    });

    // Push a console error diagnostic
    ext.ws.send(
      JSON.stringify({
        type: 'ext:diagnostics',
        tabId: 50,
        console: { level: 'error', message: 'Boom', timestamp: Date.now() },
      })
    );

    // Connect a real shim WebSocket
    const shimWs = new WebSocket(`ws://127.0.0.1:${port}/shim`);
    cleanups.push(
      () =>
        new Promise<void>((r) => {
          if (shimWs.readyState === WebSocket.CLOSED) return r();
          shimWs.once('close', () => r());
          shimWs.close();
        })
    );

    const nextShimMsg = () =>
      new Promise<HubToShimMessage>((resolve) => {
        shimWs.once('message', (raw) => resolve(JSON.parse(raw.toString('utf8')) as HubToShimMessage));
      });

    await new Promise<void>((r) => shimWs.once('open', () => r()));
    shimWs.send(
      JSON.stringify({
        type: 'shim:auth',
        protocolVersion: PROTOCOL_VERSION,
        secret: hub.store.getHubSecret(),
        clientId: 'test-shim',
      })
    );
    const authOk = await nextShimMsg();
    assert.equal(authOk.type, 'hub:auth_ok');

    // Call nya_diagnostics via shim
    shimWs.send(
      JSON.stringify({
        type: 'shim:rpc_request',
        id: 'req-1',
        method: 'nya_diagnostics',
        params: { profile: 'main', tabId: 50, attachCdp: true },
      })
    );
    const diagResp = await nextShimMsg();
    assert.equal(diagResp.type, 'hub:rpc_response');
    assert.equal(diagResp.ok, true);
    const diag = diagResp.result as { console: Array<{ message: string }> };
    assert.equal(diag.console.length, 1);
    assert.equal(diag.console[0].message, 'Boom');

    // Call nya_diagnostics on-demand for a specific requestId
    shimWs.send(
      JSON.stringify({
        type: 'shim:rpc_request',
        id: 'req-1b',
        method: 'nya_diagnostics',
        params: { profile: 'main', tabId: 50, requestId: 'req-400' },
      })
    );
    const detailResp = await nextShimMsg();
    assert.equal(detailResp.type, 'hub:rpc_response');
    assert.equal(detailResp.ok, true);
    const detail = detailResp.result as { requestDetail?: { responseBody?: string; status?: number } };
    assert.equal(detail.requestDetail?.status, 400);
    assert.equal(detail.requestDetail?.responseBody, '{"error":"invalid_qty"}');

    // Call nya_takeover via shim
    shimWs.send(
      JSON.stringify({
        type: 'shim:rpc_request',
        id: 'req-2',
        method: 'nya_takeover',
        params: { profile: 'main', tabId: 50, reason: 'Enter 2FA' },
      })
    );
    const takeoverResp = await nextShimMsg();
    assert.equal(takeoverResp.type, 'hub:rpc_response');
    assert.equal(takeoverResp.ok, true);
    const tk = takeoverResp.result as { resumed: boolean; currentSnapshot?: { snapshotId: string } };
    assert.equal(tk.resumed, true);
    assert.equal(tk.currentSnapshot?.snapshotId, 'snap_after');
  });
});
