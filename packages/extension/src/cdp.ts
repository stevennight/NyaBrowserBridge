import type { ConsoleEntry, NetworkErrorEntry, ScreenshotResult } from '@nya/shared';

export type DiagnosticCallback = (
  tabId: number,
  consoleEntry?: ConsoleEntry,
  networkError?: NetworkErrorEntry
) => void;

const DEBUGGER_VERSION = '1.3';

export class CdpManager {
  private readonly attachedTabs = new Set<number>();
  private readonly pendingRequests = new Map<string, { url: string; method: string; resourceType?: string }>();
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
      const req = params.request as { url?: string; method?: string } | undefined;
      if (reqId && req?.url) {
        this.pendingRequests.set(reqId, {
          url: req.url,
          method: req.method || 'GET',
          resourceType: params.type ? String(params.type) : undefined,
        });
        if (this.pendingRequests.size > 500) {
          const first = this.pendingRequests.keys().next().value;
          if (first) this.pendingRequests.delete(first);
        }
      }
      return;
    }

    if (method === 'Network.responseReceived') {
      const reqId = String(params.requestId || '');
      const resp = params.response as { url?: string; status?: number; statusText?: string } | undefined;
      const meta = this.pendingRequests.get(reqId);
      if (resp && typeof resp.status === 'number' && resp.status >= 400) {
        this.onDiagnostic(tabId, undefined, {
          url: resp.url || meta?.url || '',
          method: meta?.method || 'GET',
          status: resp.status,
          statusText: resp.statusText,
          resourceType: meta?.resourceType,
          timestamp: now,
        });
      }
      this.pendingRequests.delete(reqId);
      return;
    }

    if (method === 'Network.loadingFailed') {
      const reqId = String(params.requestId || '');
      const meta = this.pendingRequests.get(reqId);
      if (meta && !params.canceled) {
        this.onDiagnostic(tabId, undefined, {
          url: meta.url,
          method: meta.method,
          status: 0,
          errorText: String(params.errorText || 'Network loading failed'),
          resourceType: meta.resourceType,
          timestamp: now,
        });
      }
      this.pendingRequests.delete(reqId);
    }
  }
}
