import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import {
  ALLOWED_EXTENSION_ORIGIN,
  DEFAULT_HUB_HOST,
  DEFAULT_HUB_IDLE_SHUTDOWN_MS,
  DEFAULT_HUB_PORT,
  DEFAULT_RPC_TIMEOUT_MS,
  MAX_DIAGNOSTICS_PER_TAB,
  PAIRING_CODE_TTL_MS,
  PLUGIN_NAME,
  PROTOCOL_VERSION,
  WS_HEARTBEAT_INTERVAL_MS,
  WS_HEARTBEAT_TIMEOUT_MS,
  checkUrlAllowed,
  getAllowedExtensionOrigins,
  normalizePairingCode,
  type BatchResult,
  type BrowserKind,
  type ConsoleEntry,
  type DiagnosticsResult,
  type EvalResult,
  type ExtRpcMethod,
  type ExtToHubMessage,
  type HubToExtMessage,
  type HubToShimMessage,
  type HubToolMethod,
  type NetworkErrorEntry,
  type NyaBatchParams,
  type NyaDiagnosticsParams,
  type NyaEvalParams,
  type NyaPairParams,
  type NyaPairResult,
  type NyaProfilesParams,
  type NyaProfilesResult,
  type NyaScreenshotParams,
  type NyaSnapshotParams,
  type NyaTabsParams,
  type NyaTabsResult,
  type NyaTakeoverParams,
  type NyaUploadParams,
  type ProfileInfo,
  type ScreenshotResult,
  type ShimToHubMessage,
  type SnapshotResult,
  type TabInfo,
  type TakeoverResult,
} from '@nya/shared';
import { HubStore, generatePairingCode, generateSecret } from './store.js';

export const HUB_VERSION = '0.1.0';

export interface HubServerOptions {
  host?: string;
  port?: number;
  dataDir?: string;
  idleShutdownMs?: number;
  /** Additional allowed 32-char Chrome extension IDs (e.g. Chrome Web Store ID). */
  extraExtensionIds?: string[];
  /** Test-only hook to allow mock WebSocket clients without chrome-extension:// origin. */
  allowTestOrigin?: boolean;
  onIdleShutdown?: () => void;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
  method: ExtRpcMethod;
}

interface ExtensionSession {
  ws: WebSocket;
  profileId: string;
  alias: string;
  browser: BrowserKind;
  extensionVersion: string;
  authenticated: boolean;
  pairingCode?: string;
  pairingExpiresAt?: number;
  paused: boolean;
  activeTabCount: number;
  controlledTabIds: number[];
  knownTabIds: Set<number>;
  lastPongAt: number;
  lastSeenAt: string;
  pendingRpcs: Map<string, PendingRpc>;
}

interface ShimSession {
  ws: WebSocket;
  clientId: string;
  authenticated: boolean;
  lastPongAt: number;
  authTimer: NodeJS.Timeout;
}

interface PendingTakeover {
  profileId: string;
  tabId: number;
  resolve: (result: { resumed: boolean; cancelled?: boolean }) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

interface DiagnosticsBucket {
  console: ConsoleEntry[];
  networkErrors: NetworkErrorEntry[];
}

export class NyaHubServer {
  readonly store: HubStore;
  readonly host: string;
  private requestedPort: number;
  private boundPort = 0;
  private readonly idleShutdownMs: number;
  private readonly allowTestOrigin: boolean;
  private readonly allowedExtensionOrigins: Set<string>;
  private readonly onIdleShutdown?: () => void;

  private readonly httpServer: http.Server;
  private readonly wss: WebSocketServer;

  private readonly extensions = new Map<string, ExtensionSession>();
  private readonly shims = new Set<ShimSession>();
  private readonly pendingTakeovers = new Map<string, PendingTakeover>();
  private readonly diagnostics = new Map<string, DiagnosticsBucket>();

  private heartbeatTimer?: NodeJS.Timeout;
  private idleTimer?: NodeJS.Timeout;
  private closed = false;

  constructor(options: HubServerOptions = {}) {
    this.store = new HubStore(options.dataDir);
    this.host = options.host ?? DEFAULT_HUB_HOST;
    this.requestedPort = options.port ?? DEFAULT_HUB_PORT;
    this.idleShutdownMs = options.idleShutdownMs ?? DEFAULT_HUB_IDLE_SHUTDOWN_MS;
    this.allowTestOrigin = options.allowTestOrigin ?? false;
    const envExtraIds = (process.env.NYA_EXTRA_EXTENSION_IDS ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    this.allowedExtensionOrigins = getAllowedExtensionOrigins([
      ...(options.extraExtensionIds ?? []),
      ...envExtraIds,
    ]);
    this.onIdleShutdown = options.onIdleShutdown;

    this.wss = new WebSocketServer({ noServer: true, maxPayload: 32 * 1024 * 1024 });
    this.httpServer = http.createServer((req, res) => this.handleHttp(req, res));
    this.httpServer.on('upgrade', (req, socket, head) => this.handleUpgrade(req, socket, head));
  }

  get port(): number {
    return this.boundPort || this.requestedPort;
  }

  async start(): Promise<{ host: string; port: number }> {
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        this.httpServer.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        this.httpServer.off('error', onError);
        const addr = this.httpServer.address();
        if (addr && typeof addr === 'object') {
          this.boundPort = addr.port;
        }
        resolve();
      };
      this.httpServer.once('error', onError);
      this.httpServer.once('listening', onListening);
      this.httpServer.listen(this.requestedPort, this.host);
    });

    this.heartbeatTimer = setInterval(() => this.runHeartbeat(), WS_HEARTBEAT_INTERVAL_MS);
    this.heartbeatTimer.unref?.();
    this.resetIdleTimer();

    return { host: this.host, port: this.port };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;

    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.idleTimer) clearTimeout(this.idleTimer);

    for (const ext of this.extensions.values()) {
      this.rejectAllRpcs(ext, new Error('Hub shutting down'));
      try {
        ext.ws.close(1001, 'Hub shutting down');
      } catch {
        // ignore
      }
    }
    this.extensions.clear();

    for (const shim of this.shims) {
      clearTimeout(shim.authTimer);
      try {
        shim.ws.close(1001, 'Hub shutting down');
      } catch {
        // ignore
      }
    }
    this.shims.clear();

    for (const [id, pt] of this.pendingTakeovers) {
      clearTimeout(pt.timer);
      pt.reject(new Error('Hub shutting down'));
      this.pendingTakeovers.delete(id);
    }

    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
    await new Promise<void>((resolve) => this.httpServer.close(() => resolve()));
  }

  private handleHttp(req: http.IncomingMessage, res: http.ServerResponse): void {
    const origin = req.headers.origin;
    if (origin && (origin.startsWith('http://') || origin.startsWith('https://'))) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Cross-origin browser requests are forbidden' }));
      return;
    }

    const urlPath = (req.url ?? '/').split('?')[0];
    if (req.method === 'GET' && urlPath === '/healthz') {
      let onlineProfiles = 0;
      let pendingProfiles = 0;
      for (const ext of this.extensions.values()) {
        if (ext.authenticated) onlineProfiles++;
        else pendingProfiles++;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          name: PLUGIN_NAME,
          version: HUB_VERSION,
          protocolVersion: PROTOCOL_VERSION,
          pid: process.pid,
          port: this.port,
          onlineProfiles,
          pendingProfiles,
          shims: this.shims.size,
        })
      );
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  }

  private handleUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): void {
    const urlPath = (req.url ?? '/').split('?')[0];
    const origin = req.headers.origin;

    if (urlPath === '/ext') {
      const originAllowed =
        (origin !== undefined && this.allowedExtensionOrigins.has(origin)) ||
        (this.allowTestOrigin && (!origin || origin === ALLOWED_EXTENSION_ORIGIN));
      if (!originAllowed) {
        this.rejectUpgrade(socket, 403, 'Forbidden extension origin');
        return;
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => this.onExtensionSocket(ws));
      return;
    }

    if (urlPath === '/shim') {
      // Reject any browser-supplied Origin header on the local MCP Shim endpoint.
      if (origin) {
        this.rejectUpgrade(socket, 403, 'Origin header not allowed on /shim');
        return;
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => this.onShimSocket(ws));
      return;
    }

    this.rejectUpgrade(socket, 404, 'Unknown WebSocket path');
  }

  private rejectUpgrade(socket: Duplex, statusCode: number, message: string): void {
    socket.write(
      `HTTP/1.1 ${statusCode} ${message}\r\nConnection: close\r\nContent-Type: text/plain\r\n\r\n${message}`
    );
    socket.destroy();
  }

  // -------------------------------------------------------------------------
  // Extension WebSocket Handling
  // -------------------------------------------------------------------------

  private onExtensionSocket(ws: WebSocket): void {
    let session: ExtensionSession | undefined;
    const helloTimer = setTimeout(() => {
      if (!session) {
        ws.close(4000, 'Missing ext:hello');
      }
    }, 10_000);
    helloTimer.unref?.();

    ws.on('message', (raw) => {
      let msg: ExtToHubMessage;
      try {
        msg = JSON.parse(raw.toString('utf8')) as ExtToHubMessage;
      } catch {
        this.sendExt(ws, { type: 'hub:error', code: 'BAD_JSON', message: 'Invalid JSON message' });
        return;
      }

      if (msg.type === 'ext:hello') {
        clearTimeout(helloTimer);
        session = this.handleExtHello(ws, msg);
        this.resetIdleTimer();
        return;
      }

      if (!session) {
        this.sendExt(ws, {
          type: 'hub:error',
          code: 'HANDSHAKE_REQUIRED',
          message: 'Send ext:hello first',
        });
        return;
      }

      session.lastPongAt = Date.now();
      session.lastSeenAt = new Date().toISOString();

      switch (msg.type) {
        case 'ext:pong':
          break;
        case 'ext:request_pairing':
          if (!session.authenticated) {
            session.pairingCode = generatePairingCode();
            session.pairingExpiresAt = Date.now() + PAIRING_CODE_TTL_MS;
            this.sendExt(ws, {
              type: 'hub:welcome',
              status: 'pending',
              profileId: session.profileId,
              alias: session.alias,
              isDefault: false,
              pairingCode: session.pairingCode,
              pairingExpiresAt: session.pairingExpiresAt,
              hubVersion: HUB_VERSION,
            });
          }
          break;
        case 'ext:state_update':
          if (msg.paused !== undefined) session.paused = Boolean(msg.paused);
          if (msg.activeTabCount !== undefined) session.activeTabCount = msg.activeTabCount;
          if (Array.isArray(msg.controlledTabIds)) {
            session.controlledTabIds = msg.controlledTabIds;
            for (const tid of msg.controlledTabIds) session.knownTabIds.add(tid);
          }
          if (msg.alias !== undefined && msg.alias.trim()) {
            session.alias = msg.alias.trim();
            if (session.authenticated) {
              this.store.updateProfileMeta(session.profileId, {
                alias: session.alias,
                lastSeenAt: session.lastSeenAt,
              });
            }
          }
          if (msg.domainRules && session.authenticated) {
            this.store.setDomainRules(msg.domainRules);
          }
          break;
        case 'ext:rpc_response': {
          const pending = session.pendingRpcs.get(msg.id);
          if (pending) {
            clearTimeout(pending.timer);
            session.pendingRpcs.delete(msg.id);
            if (msg.ok) pending.resolve(msg.result);
            else pending.reject(new Error(msg.error || `Extension RPC "${pending.method}" failed`));
          }
          break;
        }
        case 'ext:takeover_resolved': {
          const pt = this.pendingTakeovers.get(msg.takeoverId);
          if (pt && pt.profileId === session.profileId) {
            clearTimeout(pt.timer);
            this.pendingTakeovers.delete(msg.takeoverId);
            pt.resolve({ resumed: msg.resumed, cancelled: msg.cancelled });
          }
          break;
        }
        case 'ext:diagnostics': {
          if (session.authenticated) {
            this.recordDiagnostic(session.profileId, msg.tabId, msg.console, msg.networkError);
          }
          break;
        }
      }
    });

    ws.on('close', () => {
      clearTimeout(helloTimer);
      if (session && this.extensions.get(session.profileId) === session) {
        this.extensions.delete(session.profileId);
        this.rejectAllRpcs(session, new Error(`Profile "${session.alias}" disconnected`));
        for (const [id, pt] of this.pendingTakeovers) {
          if (pt.profileId === session.profileId) {
            clearTimeout(pt.timer);
            this.pendingTakeovers.delete(id);
            pt.resolve({ resumed: false, cancelled: true });
          }
        }
        if (session.authenticated) {
          this.store.updateProfileMeta(session.profileId, { lastSeenAt: new Date().toISOString() });
        }
      }
      this.resetIdleTimer();
    });
  }

  private handleExtHello(
    ws: WebSocket,
    msg: Extract<ExtToHubMessage, { type: 'ext:hello' }>
  ): ExtensionSession {
    const profileId = String(msg.profileId || '').trim();
    if (!profileId || profileId.length > 128) {
      this.sendExt(ws, { type: 'hub:error', code: 'INVALID_PROFILE', message: 'Invalid profileId' });
      ws.close(4002, 'Invalid profileId');
      throw new Error('Invalid profileId');
    }

    const previous = this.extensions.get(profileId);
    if (previous && previous.ws !== ws) {
      this.rejectAllRpcs(previous, new Error('Replaced by newer extension connection'));
      try {
        previous.ws.close(1000, 'Replaced');
      } catch {
        // ignore
      }
    }

    const now = new Date().toISOString();
    const browser: BrowserKind = msg.browser || 'unknown';
    const stored = this.store.getProfile(profileId);
    const authenticated = this.store.verifyProfileToken(profileId, msg.token);

    let alias = msg.alias?.trim() || stored?.alias || this.store.nextDefaultAlias(browser);
    let pairingCode: string | undefined;
    let pairingExpiresAt: number | undefined;

    if (authenticated && stored) {
      alias = stored.alias || alias;
      this.store.updateProfileMeta(profileId, { browser, lastSeenAt: now });
      if (!this.store.getDefaultProfileId()) {
        this.store.setDefaultProfileId(profileId);
      }
    } else {
      pairingCode = generatePairingCode();
      pairingExpiresAt = Date.now() + PAIRING_CODE_TTL_MS;
    }

    const session: ExtensionSession = {
      ws,
      profileId,
      alias,
      browser,
      extensionVersion: msg.extensionVersion || '0.0.0',
      authenticated,
      pairingCode,
      pairingExpiresAt,
      paused: false,
      activeTabCount: 0,
      controlledTabIds: [],
      knownTabIds: new Set(),
      lastPongAt: Date.now(),
      lastSeenAt: now,
      pendingRpcs: new Map(),
    };

    this.extensions.set(profileId, session);

    this.sendExt(ws, {
      type: 'hub:welcome',
      status: authenticated ? 'authenticated' : 'pending',
      profileId,
      alias,
      isDefault: authenticated && this.store.getDefaultProfileId() === profileId,
      pairingCode,
      pairingExpiresAt,
      hubVersion: HUB_VERSION,
      domainRules: authenticated ? this.store.getDomainRules() : undefined,
    });

    return session;
  }

  private sendExt(ws: WebSocket, msg: HubToExtMessage): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(msg));
    }
  }

  private callExt<T = unknown>(
    session: ExtensionSession,
    method: ExtRpcMethod,
    params: Record<string, unknown>,
    timeoutMs: number = DEFAULT_RPC_TIMEOUT_MS
  ): Promise<T> {
    if (!session.authenticated) {
      return Promise.reject(
        new Error(`Profile "${session.alias}" is not paired yet. Call nya_pair first.`)
      );
    }
    if (session.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error(`Profile "${session.alias}" is disconnected.`));
    }

    const id = crypto.randomUUID();
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        session.pendingRpcs.delete(id);
        reject(new Error(`RPC "${method}" timed out after ${timeoutMs}ms on "${session.alias}"`));
      }, timeoutMs);
      timer.unref?.();

      session.pendingRpcs.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
        method,
      });

      this.sendExt(session.ws, { type: 'hub:rpc_request', id, method, params });
    });
  }

  private rejectAllRpcs(session: ExtensionSession, err: Error): void {
    for (const [id, pending] of session.pendingRpcs) {
      clearTimeout(pending.timer);
      pending.reject(err);
      session.pendingRpcs.delete(id);
    }
  }

  // -------------------------------------------------------------------------
  // MCP Shim WebSocket Handling
  // -------------------------------------------------------------------------

  private onShimSocket(ws: WebSocket): void {
    const authTimer = setTimeout(() => {
      if (!shim.authenticated) {
        ws.close(4001, 'Auth timeout');
      }
    }, 5_000);
    authTimer.unref?.();

    const shim: ShimSession = {
      ws,
      clientId: '',
      authenticated: false,
      lastPongAt: Date.now(),
      authTimer,
    };
    this.shims.add(shim);
    this.resetIdleTimer();

    ws.on('message', async (raw) => {
      let msg: ShimToHubMessage;
      try {
        msg = JSON.parse(raw.toString('utf8')) as ShimToHubMessage;
      } catch {
        this.sendShim(ws, { type: 'hub:error', code: 'BAD_JSON', message: 'Invalid JSON' });
        return;
      }

      shim.lastPongAt = Date.now();

      if (msg.type === 'shim:auth') {
        if (!this.store.verifyHubSecret(msg.secret)) {
          this.sendShim(ws, { type: 'hub:error', code: 'UNAUTHORIZED', message: 'Invalid secret' });
          ws.close(4001, 'Unauthorized');
          return;
        }
        clearTimeout(authTimer);
        shim.authenticated = true;
        shim.clientId = msg.clientId || crypto.randomUUID();
        this.sendShim(ws, { type: 'hub:auth_ok', hubVersion: HUB_VERSION, pid: process.pid });
        return;
      }

      if (!shim.authenticated) {
        this.sendShim(ws, { type: 'hub:error', code: 'UNAUTHORIZED', message: 'Authenticate first' });
        return;
      }

      if (msg.type === 'shim:pong') return;

      if (msg.type === 'shim:rpc_request') {
        try {
          const result = await this.handleToolCall(msg.method, msg.params ?? {});
          this.sendShim(ws, { type: 'hub:rpc_response', id: msg.id, ok: true, result });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          this.sendShim(ws, { type: 'hub:rpc_response', id: msg.id, ok: false, error: message });
        }
      }
    });

    ws.on('close', () => {
      clearTimeout(authTimer);
      this.shims.delete(shim);
      this.resetIdleTimer();
    });
  }

  private sendShim(ws: WebSocket, msg: HubToShimMessage): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(msg));
    }
  }

  // -------------------------------------------------------------------------
  // Heartbeat & Idle Shutdown
  // -------------------------------------------------------------------------

  private runHeartbeat(): void {
    const now = Date.now();
    for (const ext of this.extensions.values()) {
      if (now - ext.lastPongAt > WS_HEARTBEAT_TIMEOUT_MS) {
        try {
          ext.ws.terminate();
        } catch {
          // ignore
        }
        continue;
      }
      this.sendExt(ext.ws, { type: 'hub:ping', ts: now });
    }
    for (const shim of this.shims) {
      if (now - shim.lastPongAt > WS_HEARTBEAT_TIMEOUT_MS) {
        try {
          shim.ws.terminate();
        } catch {
          // ignore
        }
        continue;
      }
      this.sendShim(shim.ws, { type: 'hub:ping', ts: now });
    }
  }

  private resetIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
    if (this.idleShutdownMs <= 0 || this.closed) return;
    if (this.extensions.size === 0 && this.shims.size === 0) {
      this.idleTimer = setTimeout(() => {
        if (this.extensions.size === 0 && this.shims.size === 0) {
          void this.close().then(() => this.onIdleShutdown?.());
        }
      }, this.idleShutdownMs);
      this.idleTimer.unref?.();
    }
  }

  // -------------------------------------------------------------------------
  // Profile / Tab Routing & Diagnostics
  // -------------------------------------------------------------------------

  private toProfileInfo(ext: ExtensionSession): ProfileInfo {
    const stored = this.store.getProfile(ext.profileId);
    return {
      profileId: ext.profileId,
      alias: ext.alias,
      browser: ext.browser,
      status: ext.authenticated ? 'online' : 'pending',
      isDefault: ext.authenticated && this.store.getDefaultProfileId() === ext.profileId,
      activeTabCount: ext.activeTabCount,
      controlledTabIds: [...ext.controlledTabIds],
      paused: ext.paused,
      lastSeenAt: ext.lastSeenAt,
      pairedAt: stored?.pairedAt,
      pairingCode: ext.authenticated ? undefined : ext.pairingCode,
      extensionVersion: ext.extensionVersion,
    };
  }

  private getOnlineSessions(): ExtensionSession[] {
    return Array.from(this.extensions.values()).filter((e) => e.authenticated);
  }

  private getPendingSessions(): ExtensionSession[] {
    const now = Date.now();
    return Array.from(this.extensions.values()).filter(
      (e) => !e.authenticated && (!e.pairingExpiresAt || e.pairingExpiresAt > now)
    );
  }

  private resolveSession(profile?: string, tabId?: number): ExtensionSession {
    const online = this.getOnlineSessions();

    if (profile && profile.trim()) {
      const q = profile.trim();
      const lower = q.toLowerCase();
      const match = online.find(
        (s) => s.profileId === q || s.alias.toLowerCase() === lower
      );
      if (!match) {
        const pending = this.getPendingSessions();
        const available = online.map((s) => `"${s.alias}"`).join(', ') || 'none';
        const pendingHint =
          pending.length > 0
            ? ` Pending pairing: ${pending.map((p) => `"${p.alias}"`).join(', ')}.`
            : '';
        throw new Error(
          `Profile "${profile}" is not online. Online profiles: ${available}.${pendingHint}`
        );
      }
      return match;
    }

    if (tabId !== undefined) {
      const byTab = online.filter(
        (s) => s.knownTabIds.has(tabId) || s.controlledTabIds.includes(tabId)
      );
      if (byTab.length === 1) return byTab[0];
    }

    if (online.length === 0) {
      const pending = this.getPendingSessions();
      if (pending.length > 0) {
        const list = pending.map((p) => `${p.alias} (code shown in extension popup)`).join(', ');
        throw new Error(
          `No paired external browsers are online. Pending browsers awaiting pairing: ${list}. Call nya_pair to approve one.`
        );
      }
      throw new Error(
        'No external browsers are connected. Open Chrome/Edge/Brave with the NyaBrowserBridge extension installed.'
      );
    }

    if (online.length === 1) {
      return online[0];
    }

    // Multiple online profiles and no unambiguous profile or tabId:
    // refuse to guess silently so we never click inside the wrong account.
    const defaultId = this.store.getDefaultProfileId();
    const list = online
      .map((s) => `"${s.alias}"${s.profileId === defaultId ? ' (default)' : ''}`)
      .join(', ');
    throw new Error(
      `Multiple browsers are online (${list}). Specify the "profile" alias explicitly (or pass a known "tabId") to avoid acting on the wrong account.`
    );
  }

  private recordDiagnostic(
    profileId: string,
    tabId: number,
    consoleEntry?: ConsoleEntry,
    networkError?: NetworkErrorEntry
  ): void {
    const key = `${profileId}:${tabId}`;
    let bucket = this.diagnostics.get(key);
    if (!bucket) {
      bucket = { console: [], networkErrors: [] };
      this.diagnostics.set(key, bucket);
    }
    if (consoleEntry) {
      bucket.console.push(consoleEntry);
      if (bucket.console.length > MAX_DIAGNOSTICS_PER_TAB) {
        bucket.console.shift();
      }
    }
    if (networkError) {
      bucket.networkErrors.push(networkError);
      if (bucket.networkErrors.length > MAX_DIAGNOSTICS_PER_TAB) {
        bucket.networkErrors.shift();
      }
    }
  }

  // -------------------------------------------------------------------------
  // Tool Dispatch
  // -------------------------------------------------------------------------

  async handleToolCall(method: HubToolMethod, rawParams: Record<string, unknown>): Promise<unknown> {
    switch (method) {
      case 'nya_profiles':
        return this.toolProfiles(rawParams as unknown as NyaProfilesParams);
      case 'nya_pair':
        return this.toolPair(rawParams as unknown as NyaPairParams);
      case 'nya_tabs':
        return this.toolTabs(rawParams as unknown as NyaTabsParams);
      case 'nya_snapshot':
        return this.toolSnapshot(rawParams as unknown as NyaSnapshotParams);
      case 'nya_batch':
        return this.toolBatch(rawParams as unknown as NyaBatchParams);
      case 'nya_screenshot':
        return this.toolScreenshot(rawParams as unknown as NyaScreenshotParams);
      case 'nya_eval':
        return this.toolEval(rawParams as unknown as NyaEvalParams);
      case 'nya_diagnostics':
        return this.toolDiagnostics(rawParams as unknown as NyaDiagnosticsParams);
      case 'nya_upload':
        return this.toolUpload(rawParams as unknown as NyaUploadParams);
      case 'nya_takeover':
        return this.toolTakeover(rawParams as unknown as NyaTakeoverParams);
      default:
        throw new Error(`Unknown tool method: ${String(method)}`);
    }
  }

  private toolProfiles(params: NyaProfilesParams): NyaProfilesResult {
    const action = params.action ?? 'list';

    if (action === 'set_default') {
      if (!params.profile) throw new Error('Missing "profile" parameter.');
      const stored = this.store.findProfileByQuery(params.profile);
      if (!stored) throw new Error(`Paired profile "${params.profile}" not found.`);
      this.store.setDefaultProfileId(stored.profileId);
    } else if (action === 'rename') {
      if (!params.profile || !params.alias) {
        throw new Error('Both "profile" and "alias" are required to rename.');
      }
      const stored = this.store.findProfileByQuery(params.profile);
      if (!stored) throw new Error(`Paired profile "${params.profile}" not found.`);
      const updated = this.store.updateProfileMeta(stored.profileId, { alias: params.alias });
      const live = this.extensions.get(stored.profileId);
      if (live && updated) {
        live.alias = updated.alias;
        void this.callExt(live, 'config.update', { alias: updated.alias }).catch(() => {});
      }
    } else if (action === 'revoke') {
      if (!params.profile) throw new Error('Missing "profile" parameter.');
      const stored = this.store.findProfileByQuery(params.profile);
      if (!stored) throw new Error(`Paired profile "${params.profile}" not found.`);
      this.store.revokeProfile(stored.profileId);
      const live = this.extensions.get(stored.profileId);
      if (live) {
        this.sendExt(live.ws, { type: 'hub:revoked', reason: 'Revoked by user' });
        live.ws.close(4003, 'Revoked');
      }
    }

    const result: ProfileInfo[] = [];
    const seen = new Set<string>();

    for (const ext of this.extensions.values()) {
      result.push(this.toProfileInfo(ext));
      seen.add(ext.profileId);
    }

    if (params.includeOffline) {
      const defaultId = this.store.getDefaultProfileId();
      for (const stored of this.store.listProfiles()) {
        if (seen.has(stored.profileId)) continue;
        result.push({
          profileId: stored.profileId,
          alias: stored.alias,
          browser: stored.browser,
          status: 'offline',
          isDefault: stored.profileId === defaultId,
          activeTabCount: 0,
          controlledTabIds: [],
          paused: false,
          lastSeenAt: stored.lastSeenAt,
          pairedAt: stored.pairedAt,
        });
      }
    }

    return {
      profiles: result,
      defaultProfileId: this.store.getDefaultProfileId(),
      hubPort: this.port,
    };
  }

  private toolPair(params: NyaPairParams): NyaPairResult {
    const pending = this.getPendingSessions();
    if (pending.length === 0) {
      return {
        ok: false,
        pending: [],
        message: 'No external browser profiles are currently waiting to be paired.',
      };
    }

    let target: ExtensionSession | undefined;

    if (params.code) {
      const normalized = normalizePairingCode(params.code);
      target = pending.find((p) => p.pairingCode === normalized);
      if (!target) {
        return {
          ok: false,
          pending: pending.map((p) => ({ ...this.toProfileInfo(p), pairingCode: undefined })),
          message: `No pending browser matched pairing code "${params.code}". Check the 6-digit code shown in the extension popup.`,
        };
      }
    } else if (params.profileId) {
      target = pending.find((p) => p.profileId === params.profileId);
      if (!target) {
        return {
          ok: false,
          pending: pending.map((p) => ({ ...this.toProfileInfo(p), pairingCode: undefined })),
          message: `No pending browser matched profileId "${params.profileId}".`,
        };
      }
    } else if (pending.length === 1) {
      target = pending[0];
    } else {
      return {
        ok: false,
        pending: pending.map((p) => ({ ...this.toProfileInfo(p), pairingCode: undefined })),
        message: `Multiple browsers (${pending.length}) are awaiting pairing. Pass the 6-digit "code" from the desired browser's popup.`,
      };
    }

    const token = generateSecret(32);
    const alias = params.alias?.trim() || target.alias || this.store.nextDefaultAlias(target.browser);
    const saved = this.store.savePairedProfile({
      profileId: target.profileId,
      alias,
      browser: target.browser,
      token,
    });

    target.authenticated = true;
    target.alias = saved.alias;
    target.pairingCode = undefined;
    target.pairingExpiresAt = undefined;

    const isDefault = this.store.getDefaultProfileId() === target.profileId;
    this.sendExt(target.ws, {
      type: 'hub:paired',
      token,
      alias: saved.alias,
      isDefault,
    });

    return {
      ok: true,
      profile: this.toProfileInfo(target),
      message: `Paired browser "${saved.alias}" (${saved.browser}). It will reconnect automatically from now on.`,
    };
  }

  private async toolTabs(params: NyaTabsParams): Promise<NyaTabsResult> {
    const action = params.action ?? 'list';

    if (action === 'list') {
      const targets = params.profile
        ? [this.resolveSession(params.profile)]
        : this.getOnlineSessions();
      if (targets.length === 0) {
        return { tabs: [] };
      }
      const allTabs: TabInfo[] = [];
      await Promise.all(
        targets.map(async (session) => {
          const tabs = await this.callExt<TabInfo[]>(session, 'tabs.list', {});
          session.knownTabIds = new Set(tabs.map((t) => t.tabId));
          session.activeTabCount = tabs.length;
          for (const t of tabs) {
            allTabs.push({
              ...t,
              profileId: session.profileId,
              profileAlias: session.alias,
            });
          }
        })
      );
      return { tabs: allTabs };
    }

    if (action === 'create') {
      const session = this.resolveSession(params.profile);
      if (params.url) {
        const check = checkUrlAllowed(params.url, this.store.getDomainRules());
        if (!check.allowed) {
          throw new Error(check.reason || 'URL blocked by security policy');
        }
      }
      const tab = await this.callExt<TabInfo>(session, 'tabs.create', {
        url: params.url ?? 'about:blank',
        active: params.active ?? true,
      });
      session.knownTabIds.add(tab.tabId);
      return { tab: { ...tab, profileId: session.profileId, profileAlias: session.alias } };
    }

    if (params.tabId === undefined) {
      throw new Error(`"tabId" is required for tabs action "${action}".`);
    }

    const session = this.resolveSession(params.profile, params.tabId);

    if (action === 'activate') {
      const tab = await this.callExt<TabInfo>(session, 'tabs.activate', { tabId: params.tabId });
      return { tab: { ...tab, profileId: session.profileId, profileAlias: session.alias } };
    }
    if (action === 'close') {
      await this.callExt(session, 'tabs.close', { tabId: params.tabId });
      session.knownTabIds.delete(params.tabId);
      return { closed: true };
    }
    if (action === 'detach') {
      await this.callExt(session, 'tabs.detach', { tabId: params.tabId });
      return { detached: true };
    }

    throw new Error(`Unsupported tabs action: ${String(action)}`);
  }

  private async toolSnapshot(params: NyaSnapshotParams): Promise<SnapshotResult> {
    const session = this.resolveSession(params.profile, params.tabId);
    if (session.paused) {
      throw new Error(`Profile "${session.alias}" is paused by the user. Ask them to resume in the extension.`);
    }
    const snap = await this.callExt<SnapshotResult>(session, 'snapshot', {
      tabId: params.tabId,
      scopeSelector: params.scopeSelector,
      maxElements: params.maxElements,
      includeAllFrames: params.includeAllFrames,
    });
    session.knownTabIds.add(snap.tabId);
    return {
      ...snap,
      profileId: session.profileId,
      profileAlias: session.alias,
    };
  }

  private async toolBatch(params: NyaBatchParams): Promise<BatchResult> {
    const session = this.resolveSession(params.profile, params.tabId);
    if (session.paused) {
      return {
        ok: false,
        completedSteps: 0,
        totalSteps: params.actions.length,
        pausedByUser: true,
        error: `Profile "${session.alias}" is paused by the user.`,
        results: [],
      };
    }

    const rules = this.store.getDomainRules();
    let extraWaitMs = 0;
    for (let i = 0; i < params.actions.length; i++) {
      const act = params.actions[i];
      if (act.op === 'navigate') {
        const targetUrl = act.url ?? act.value ?? '';
        const check = checkUrlAllowed(targetUrl, rules);
        if (!check.allowed) {
          return {
            ok: false,
            completedSteps: 0,
            totalSteps: params.actions.length,
            failedStep: i + 1,
            takeoverRequired: check.sensitive,
            takeoverReason: check.sensitive ? check.reason : undefined,
            error: `Step ${i + 1} (navigate) blocked: ${check.reason}`,
            results: [],
          };
        }
      }
      if (act.timeoutMs) extraWaitMs += Math.min(act.timeoutMs, 30_000);
      if (act.ms) extraWaitMs += Math.min(act.ms, 15_000);
    }

    const timeoutMs = Math.min(DEFAULT_RPC_TIMEOUT_MS + params.actions.length * 2_000 + extraWaitMs, 180_000);
    const result = await this.callExt<BatchResult>(
      session,
      'batch',
      {
        tabId: params.tabId,
        snapshotId: params.snapshotId,
        actions: params.actions,
        returnSnapshot: params.returnSnapshot ?? false,
        scopeSelector: params.scopeSelector,
      },
      timeoutMs
    );

    if (result.currentSnapshot) {
      session.knownTabIds.add(result.currentSnapshot.tabId);
      result.currentSnapshot.profileId = session.profileId;
      result.currentSnapshot.profileAlias = session.alias;
    }
    return result;
  }

  private async toolScreenshot(params: NyaScreenshotParams): Promise<ScreenshotResult> {
    const session = this.resolveSession(params.profile, params.tabId);
    return this.callExt<ScreenshotResult>(session, 'screenshot', {
      tabId: params.tabId,
      selector: params.selector,
      ref: params.ref,
      fullPage: params.fullPage ?? false,
      format: params.format ?? 'png',
      quality: params.quality ?? 85,
    });
  }

  private async toolEval(params: NyaEvalParams): Promise<EvalResult> {
    const session = this.resolveSession(params.profile, params.tabId);
    if (session.paused) {
      throw new Error(`Profile "${session.alias}" is paused by the user.`);
    }
    return this.callExt<EvalResult>(session, 'eval', {
      tabId: params.tabId,
      expression: params.expression,
      awaitPromise: params.awaitPromise ?? true,
      useCdp: params.useCdp ?? false,
    });
  }

  private async toolDiagnostics(params: NyaDiagnosticsParams): Promise<DiagnosticsResult> {
    const session = this.resolveSession(params.profile, params.tabId);
    const extInfo = await this.callExt<{
      tabId: number;
      url: string;
      cdpAttached: boolean;
      networkErrors?: NetworkErrorEntry[];
      networkRequests?: NetworkErrorEntry[];
      requestDetail?: NetworkErrorEntry;
    }>(session, 'diagnostics', {
      tabId: params.tabId,
      attachCdp: params.attachCdp ?? false,
      clear: params.clear ?? false,
      includeAllRequests: params.includeAllRequests ?? false,
      urlFilter: params.urlFilter,
      resourceTypes: params.resourceTypes,
      requestId: params.requestId,
      includeBodies: params.includeBodies ?? false,
      maxBodyChars: params.maxBodyChars,
      limit: params.limit,
    });

    if (extInfo.requestDetail) {
      return {
        tabId: extInfo.tabId,
        url: extInfo.url,
        console: [],
        networkErrors: [],
        requestDetail: extInfo.requestDetail,
        cdpAttached: extInfo.cdpAttached,
      };
    }

    const key = `${session.profileId}:${extInfo.tabId}`;
    const bucket = this.diagnostics.get(key) ?? { console: [], networkErrors: [] };
    const limit = Math.min(Math.max(1, params.limit ?? 50), 200);

    const consoleFiltered = (
      params.levels && params.levels.length > 0
        ? bucket.console.filter((c) => params.levels!.includes(c.level))
        : [...bucket.console]
    ).slice(-limit);

    let networkErrors: NetworkErrorEntry[];
    if (Array.isArray(extInfo.networkErrors)) {
      networkErrors = extInfo.networkErrors;
    } else {
      const needle = params.urlFilter?.trim().toLowerCase() || '';
      const typeSet =
        params.resourceTypes && params.resourceTypes.length > 0
          ? new Set(params.resourceTypes.map((t) => t.toLowerCase()))
          : undefined;
      networkErrors = bucket.networkErrors
        .filter((e) => {
          if (needle && !e.url.toLowerCase().includes(needle)) return false;
          if (typeSet && (!e.resourceType || !typeSet.has(e.resourceType.toLowerCase()))) return false;
          return true;
        })
        .slice(-limit);
    }

    if (params.clear) {
      this.diagnostics.set(key, { console: [], networkErrors: [] });
    }

    return {
      tabId: extInfo.tabId,
      url: extInfo.url,
      console: consoleFiltered,
      networkErrors,
      networkRequests: extInfo.networkRequests,
      cdpAttached: extInfo.cdpAttached,
    };
  }

  private async toolUpload(params: NyaUploadParams): Promise<{ ok: boolean; fileCount: number; message?: string }> {
    const session = this.resolveSession(params.profile, params.tabId);
    if (!Array.isArray(params.files) || params.files.length === 0) {
      throw new Error('At least one file path is required.');
    }
    const resolvedFiles = params.files.map((f) => {
      const abs = path.resolve(f);
      if (!fs.existsSync(abs)) {
        throw new Error(`File not found: ${abs}`);
      }
      return abs;
    });

    return this.callExt(session, 'upload', {
      tabId: params.tabId,
      selector: params.selector,
      ref: params.ref,
      files: resolvedFiles,
    });
  }

  private async toolTakeover(params: NyaTakeoverParams): Promise<TakeoverResult> {
    const session = this.resolveSession(params.profile, params.tabId);
    const takeoverId = crypto.randomUUID();
    const timeoutMs = Math.min(params.timeoutMs ?? 5 * 60_000, 15 * 60_000);

    const started = await this.callExt<{ tabId: number }>(session, 'takeover.start', {
      tabId: params.tabId,
      takeoverId,
      reason: params.reason,
      instructions: params.instructions,
    });

    const outcome = await new Promise<{ resumed: boolean; cancelled?: boolean }>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingTakeovers.delete(takeoverId);
        void this.callExt(session, 'takeover.stop', {
          tabId: started.tabId,
          takeoverId,
        }).catch(() => {});
        resolve({ resumed: false, cancelled: true });
      }, timeoutMs);
      timer.unref?.();

      this.pendingTakeovers.set(takeoverId, {
        profileId: session.profileId,
        tabId: started.tabId,
        resolve,
        reject,
        timer,
      });
    });

    let currentSnapshot: SnapshotResult | undefined;
    if (outcome.resumed && (params.returnSnapshot ?? true)) {
      try {
        currentSnapshot = await this.toolSnapshot({
          profile: session.profileId,
          tabId: started.tabId,
        });
      } catch {
        // ignore snapshot failure right after takeover
      }
    }

    return {
      resumed: outcome.resumed,
      cancelled: outcome.cancelled,
      reason: params.reason,
      message: outcome.resumed
        ? 'User completed manual takeover and resumed automation.'
        : 'Takeover was cancelled or timed out.',
      currentSnapshot,
    };
  }
}
