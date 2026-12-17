import type { ConsoleEntry, NetworkErrorEntry, ScreenshotResult } from '@nya/shared';

export type DiagnosticCallback = (
  tabId: number,
  consoleEntry?: ConsoleEntry,
  networkError?: NetworkErrorEntry
) => void;

const DEBUGGER_VERSION = '1.3';
const MAX_TRACKED_REQUESTS_PER_TAB = 200;
const MAX_CACHED_BODY_CHARS = 16_384;

interface TrackedRequest {
  requestId: string;
  url: string;
  method: string;
  resourceType?: string;
  mimeType?: string;
  status: number;
  statusText?: string;
  errorText?: string;
  timestamp: number;
  startTimeMs: number;
  durationMs?: number;
  requestHeaders?: Record<string, string>;
  responseHeaders?: Record<string, string>;
  hasRequestBody?: boolean;
  hasResponseBody?: boolean;
  requestBody?: string;
  responseBody?: string;
  isError: boolean;
}

function isTextLikeMime(mime?: string): boolean {
  if (!mime) return true;
  const m = mime.toLowerCase();
  return (
    m.startsWith('text/') ||
    m.includes('json') ||
    m.includes('xml') ||
    m.includes('javascript') ||
    m.includes('ecmascript') ||
    m.includes('x-www-form-urlencoded') ||
    m.includes('graphql')
  );
}

function truncateHeaders(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const s = String(v ?? '');
    out[k] = s.length > 500 ? s.slice(0, 499) + '…' : s;
  }
  return out;
}

export class CdpManager {
  private readonly attachedTabs = new Set<number>();
  private readonly tabRequests = new Map<number, Map<string, TrackedRequest>>();
  private readonly onDiagnostic: DiagnosticCallback;

  constructor(onDiagnostic: DiagnosticCallback) {
    this.onDiagnostic = onDiagnostic;

    chrome.debugger.onEvent.addListener((source, method, params) => {
      const tabId = source.tabId;
      if (tabId === undefined) return;
      this.handleEvent(tabId, method, (params || {}) as Record<string, unknown>);
    });

    chrome.debugger.onDetach.addListener((source) => {
      if (source.tabId !== undefined) {
        this.attachedTabs.delete(source.tabId);
      }
    });

    chrome.tabs.onRemoved.addListener((tabId) => {
      this.attachedTabs.delete(tabId);
      this.tabRequests.delete(tabId);
    });
  }

  isAttached(tabId: number): boolean {
    return this.attachedTabs.has(tabId);
  }

  async attach(tabId: number, enableDiagnostics = false): Promise<void> {
    if (!this.attachedTabs.has(tabId)) {
      await chrome.debugger.attach({ tabId }, DEBUGGER_VERSION);
      this.attachedTabs.add(tabId);
    }
    if (enableDiagnostics) {
      await Promise.allSettled([
        this.send(tabId, 'Runtime.enable'),
        this.send(tabId, 'Log.enable'),
        this.send(tabId, 'Network.enable'),
      ]);
    }
  }

  async detach(tabId: number): Promise<void> {
    if (!this.attachedTabs.has(tabId)) return;
    this.attachedTabs.delete(tabId);
    await chrome.debugger.detach({ tabId }).catch(() => {});
  }

  async send<T = Record<string, unknown>>(
    tabId: number,
    method: string,
    params: Record<string, unknown> = {}
  ): Promise<T> {
    if (!this.attachedTabs.has(tabId)) {
      await this.attach(tabId);
    }
    const result = await chrome.debugger.sendCommand({ tabId }, method, params);
    return (result ?? {}) as T;
  }

  async evaluate(
    tabId: number,
    expression: string,
    awaitPromise = true
  ): Promise<{ ok: boolean; value?: unknown; error?: string }> {
    const res = await this.send<{
      result?: { value?: unknown; description?: string; type?: string };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>(tabId, 'Runtime.evaluate', {
      expression,
      awaitPromise,
      returnByValue: true,
      userGesture: true,
    });

    if (res.exceptionDetails) {
      return {
        ok: false,
        error:
          res.exceptionDetails.exception?.description ||
          res.exceptionDetails.text ||
          'CDP Runtime.evaluate threw an exception',
      };
    }

    return { ok: true, value: res.result?.value };
  }

  async insertText(tabId: number, text: string): Promise<void> {
    await this.send(tabId, 'Input.insertText', { text });
  }

  async setFileInputFiles(tabId: number, selector: string, files: string[]): Promise<void> {
    await this.send(tabId, 'DOM.enable');
    const doc = await this.send<{ root: { nodeId: number } }>(tabId, 'DOM.getDocument', { depth: -1 });
    const node = await this.send<{ nodeId: number }>(tabId, 'DOM.querySelector', {
      nodeId: doc.root.nodeId,
      selector,
    });
    if (!node.nodeId) {
      throw new Error(`Could not locate file input node via CDP selector "${selector}".`);
    }
    await this.send(tabId, 'DOM.setFileInputFiles', {
      nodeId: node.nodeId,
      files,
    });
  }

  async captureScreenshot(
    tabId: number,
    opts: {
      format: 'png' | 'jpeg';
      quality?: number;
      fullPage?: boolean;
      clip?: { x: number; y: number; width: number; height: number; scale: number };
    }
  ): Promise<ScreenshotResult> {
    const params: Record<string, unknown> = {
      format: opts.format,
      fromSurface: true,
    };
    if (opts.format === 'jpeg' && opts.quality !== undefined) {
      params.quality = opts.quality;
    }
    if (opts.fullPage) {
      params.captureBeyondViewport = true;
      const metrics = await this.send<{
        contentSize?: { width: number; height: number };
      }>(tabId, 'Page.getLayoutMetrics');
      if (metrics.contentSize) {
        params.clip = {
          x: 0,
          y: 0,
          width: Math.ceil(metrics.contentSize.width),
          height: Math.ceil(metrics.contentSize.height),
          scale: 1,
        };
      }
    } else if (opts.clip) {
      params.clip = opts.clip;
    }

    const res = await this.send<{ data: string }>(tabId, 'Page.captureScreenshot', params);
    return {
      tabId,
      mimeType: opts.format === 'jpeg' ? 'image/jpeg' : 'image/png',
      base64: res.data,
    };
  }

  private getTabRequestMap(tabId: number): Map<string, TrackedRequest> {
    let map = this.tabRequests.get(tabId);
    if (!map) {
      map = new Map();
      this.tabRequests.set(tabId, map);
    }
    return map;
  }

  private async fetchResponseBody(tabId: number, req: TrackedRequest): Promise<void> {
    if (!this.attachedTabs.has(tabId)) return;
    try {
      const res = await this.send<{ body?: string; base64Encoded?: boolean }>(
        tabId,
        'Network.getResponseBody',
        { requestId: req.requestId }
      );
      if (typeof res.body !== 'string') return;
      if (res.base64Encoded) {
        if (isTextLikeMime(req.mimeType)) {
          try {
            const decoded = atob(res.body);
            req.responseBody = decoded.slice(0, MAX_CACHED_BODY_CHARS);
          } catch {
            req.responseBody = `[base64 ${res.body.length} chars]`;
          }
        } else {
          req.responseBody = `[binary ${req.mimeType || 'octet-stream'}, base64 ${res.body.length} chars]`;
        }
      } else {
        req.responseBody = res.body.slice(0, MAX_CACHED_BODY_CHARS);
      }
      req.hasResponseBody = true;
    } catch {
      // Body may have been evicted by Chromium or unavailable (e.g. preflight/redirect/network failure).
    }
  }

  clearRequests(tabId: number): void {
    this.tabRequests.delete(tabId);
  }

  private toSummary(
    req: TrackedRequest,
    includeBodies: boolean,
    maxBodyChars: number
  ): NetworkErrorEntry {
    const entry: NetworkErrorEntry = {
      requestId: req.requestId,
      url: req.url,
      method: req.method,
      status: req.status,
      statusText: req.statusText,
      errorText: req.errorText,
      resourceType: req.resourceType,
      mimeType: req.mimeType,
      durationMs: req.durationMs,
      timestamp: req.timestamp,
      hasRequestBody: req.hasRequestBody || undefined,
      hasResponseBody: req.hasResponseBody || undefined,
    };
    if (includeBodies) {
      if (req.requestBody !== undefined) {
        entry.requestBody = req.requestBody.slice(0, maxBodyChars);
      }
      if (req.responseBody !== undefined) {
        entry.responseBody = req.responseBody.slice(0, maxBodyChars);
        if (req.responseBody.length > maxBodyChars) entry.responseBodyTruncated = true;
      }
    }
    return entry;
  }

  async getRequestDetail(
    tabId: number,
    requestId: string,
    maxBodyChars = 8_000
  ): Promise<NetworkErrorEntry> {
    const capped = Math.min(Math.max(256, maxBodyChars), 32_000);
    const req = this.tabRequests.get(tabId)?.get(requestId);
    if (!req) {
      throw new Error(
        `Request "${requestId}" not found for tab ${tabId}. Call nya_diagnostics with attachCdp: true first and ensure it has not been cleared.`
      );
    }

    if (req.requestBody === undefined && req.hasRequestBody && this.attachedTabs.has(tabId)) {
      try {
        const res = await this.send<{ postData?: string }>(tabId, 'Network.getRequestPostData', {
          requestId,
        });
        if (typeof res.postData === 'string') {
          req.requestBody = res.postData.slice(0, MAX_CACHED_BODY_CHARS);
        }
      } catch {
        // ignore if unavailable
      }
    }

    if (req.responseBody === undefined && req.status > 0 && this.attachedTabs.has(tabId)) {
      await this.fetchResponseBody(tabId, req);
    }

    const detail = this.toSummary(req, true, capped);
    detail.requestHeaders = req.requestHeaders;
    detail.responseHeaders = req.responseHeaders;
    return detail;
  }

  listRequests(
    tabId: number,
    opts: {
      includeAll?: boolean;
      urlFilter?: string;
      resourceTypes?: string[];
      includeBodies?: boolean;
      maxBodyChars?: number;
      limit?: number;
    } = {}
  ): { networkErrors: NetworkErrorEntry[]; networkRequests?: NetworkErrorEntry[] } {
    const map = this.tabRequests.get(tabId);
    const maxBody = Math.min(Math.max(256, opts.maxBodyChars ?? 4_000), 32_000);
    const limit = Math.min(Math.max(1, opts.limit ?? 50), 200);
    const urlNeedle = opts.urlFilter?.trim().toLowerCase() || '';
    const typeSet =
      opts.resourceTypes && opts.resourceTypes.length > 0
        ? new Set(opts.resourceTypes.map((t) => t.toLowerCase()))
        : undefined;

    if (!map) {
      return opts.includeAll ? { networkErrors: [], networkRequests: [] } : { networkErrors: [] };
    }

    const matches = (r: TrackedRequest) => {
      if (urlNeedle && !r.url.toLowerCase().includes(urlNeedle)) return false;
      if (typeSet && (!r.resourceType || !typeSet.has(r.resourceType.toLowerCase()))) return false;
      return true;
    };

    const all = Array.from(map.values()).filter(matches);
    const errors = all
      .filter((r) => r.isError)
      .slice(-limit)
      .map((r) => this.toSummary(r, Boolean(opts.includeBodies), maxBody));

    if (!opts.includeAll) {
      return { networkErrors: errors };
    }

    const requests = all
      .slice(-limit)
      .map((r) => this.toSummary(r, Boolean(opts.includeBodies), maxBody));
    return { networkErrors: errors, networkRequests: requests };
  }

  private handleEvent(tabId: number, method: string, params: Record<string, unknown>): void {
    const now = Date.now();

    if (method === 'Runtime.consoleAPICalled') {
      const rawType = String(params.type || 'log');
      const level: ConsoleEntry['level'] =
        rawType === 'warning'
          ? 'warn'
          : rawType === 'error' || rawType === 'assert'
            ? 'error'
            : rawType === 'info'
              ? 'info'
              : rawType === 'debug'
                ? 'debug'
                : 'log';
      const args = Array.isArray(params.args)
        ? (params.args as Array<{ value?: unknown; description?: string; type?: string }>)
        : [];
      const message = args
        .map((a) => {
          if (a.value !== undefined) return typeof a.value === 'string' ? a.value : JSON.stringify(a.value);
          return a.description || `[${a.type || 'object'}]`;
        })
        .join(' ');
      this.onDiagnostic(tabId, { level, message: message.slice(0, 1000), timestamp: now });
      return;
    }

    if (method === 'Runtime.exceptionThrown') {
      const details = params.exceptionDetails as
        | { text?: string; url?: string; lineNumber?: number; exception?: { description?: string } }
        | undefined;
      if (details) {
        this.onDiagnostic(tabId, {
          level: 'error',
          message: (details.exception?.description || details.text || 'Uncaught exception').slice(0, 1000),
          source: details.url,
          line: details.lineNumber,
          timestamp: now,
        });
      }
      return;
    }

    if (method === 'Log.entryAdded') {
      const entry = params.entry as
        | { level?: string; text?: string; url?: string; lineNumber?: number }
        | undefined;
      if (entry) {
        const level: ConsoleEntry['level'] =
          entry.level === 'warning'
            ? 'warn'
            : entry.level === 'error'
              ? 'error'
              : entry.level === 'info'
                ? 'info'
                : 'log';
        this.onDiagnostic(tabId, {
          level,
          message: String(entry.text || '').slice(0, 1000),
          source: entry.url,
          line: entry.lineNumber,
          timestamp: now,
        });
      }
      return;
    }

    if (method === 'Network.requestWillBeSent') {
      const reqId = String(params.requestId || '');
      const req = params.request as
        | { url?: string; method?: string; headers?: unknown; postData?: string; hasPostData?: boolean }
        | undefined;
      if (reqId && req?.url) {
        const map = this.getTabRequestMap(tabId);
        const tracked: TrackedRequest = {
          requestId: reqId,
          url: req.url,
          method: req.method || 'GET',
          resourceType: params.type ? String(params.type) : undefined,
          status: 0,
          timestamp: now,
          startTimeMs: now,
          requestHeaders: truncateHeaders(req.headers),
          hasRequestBody: Boolean(req.hasPostData || req.postData),
          requestBody:
            typeof req.postData === 'string' ? req.postData.slice(0, MAX_CACHED_BODY_CHARS) : undefined,
          isError: false,
        };
        map.set(reqId, tracked);
        if (map.size > MAX_TRACKED_REQUESTS_PER_TAB) {
          const first = map.keys().next().value;
          if (first) map.delete(first);
        }
      }
      return;
    }

    if (method === 'Network.responseReceived') {
      const reqId = String(params.requestId || '');
      const resp = params.response as
        | { url?: string; status?: number; statusText?: string; mimeType?: string; headers?: unknown }
        | undefined;
      const map = this.getTabRequestMap(tabId);
      let tracked = map.get(reqId);
      if (resp && typeof resp.status === 'number') {
        if (!tracked) {
          tracked = {
            requestId: reqId,
            url: resp.url || '',
            method: 'GET',
            resourceType: params.type ? String(params.type) : undefined,
            status: resp.status,
            timestamp: now,
            startTimeMs: now,
            isError: false,
          };
          map.set(reqId, tracked);
        }
        tracked.status = resp.status;
        tracked.statusText = resp.statusText;
        tracked.mimeType = resp.mimeType;
        tracked.responseHeaders = truncateHeaders(resp.headers);
        tracked.durationMs = Math.max(0, now - tracked.startTimeMs);
        tracked.hasResponseBody = isTextLikeMime(resp.mimeType);

        if (resp.status >= 400) {
          tracked.isError = true;
          this.onDiagnostic(tabId, undefined, {
            requestId: reqId,
            url: tracked.url || resp.url || '',
            method: tracked.method,
            status: resp.status,
            statusText: resp.statusText,
            resourceType: tracked.resourceType,
            mimeType: tracked.mimeType,
            durationMs: tracked.durationMs,
            hasRequestBody: tracked.hasRequestBody || undefined,
            hasResponseBody: tracked.hasResponseBody || undefined,
            timestamp: now,
          });
        }
      }
      return;
    }

    if (method === 'Network.loadingFinished') {
      const reqId = String(params.requestId || '');
      const tracked = this.tabRequests.get(tabId)?.get(reqId);
      if (tracked) {
        tracked.durationMs = Math.max(0, now - tracked.startTimeMs);
        // Eagerly cache text/JSON error response bodies before Chromium evicts them;
        // still returned only on-demand (via requestId or includeBodies: true).
        if (tracked.isError && tracked.status >= 400 && isTextLikeMime(tracked.mimeType)) {
          void this.fetchResponseBody(tabId, tracked);
        }
      }
      return;
    }

    if (method === 'Network.loadingFailed') {
      const reqId = String(params.requestId || '');
      const tracked = this.tabRequests.get(tabId)?.get(reqId);
      if (tracked && !params.canceled) {
        tracked.status = 0;
        tracked.isError = true;
        tracked.errorText = String(params.errorText || 'Network loading failed');
        tracked.durationMs = Math.max(0, now - tracked.startTimeMs);
        this.onDiagnostic(tabId, undefined, {
          requestId: reqId,
          url: tracked.url,
          method: tracked.method,
          status: 0,
          errorText: tracked.errorText,
          resourceType: tracked.resourceType,
          durationMs: tracked.durationMs,
          hasRequestBody: tracked.hasRequestBody || undefined,
          timestamp: now,
        });
      }
    }
  }
}
