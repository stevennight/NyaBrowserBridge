import {
  DEFAULT_DOMAIN_RULES,
  DEFAULT_HUB_HOST,
  DEFAULT_HUB_PORT,
  PROTOCOL_VERSION,
  RECONNECT_ALARM_NAME,
  RECONNECT_ALARM_PERIOD_MIN,
  checkUrlAllowed,
  type BatchAction,
  type BatchResult,
  type BatchStepResult,
  type BrowserKind,
  type DomainRules,
  type EvalResult,
  type ExtRpcMethod,
  type ExtToHubMessage,
  type HubToExtMessage,
  type ScreenshotResult,
  type SnapshotResult,
  type TabInfo,
} from '@nya/shared';
import { CdpManager } from './cdp';
import type { OverlayState } from './overlay';

interface StoredConfig {
  profileId: string;
  alias: string;
  token?: string;
  hubHost: string;
  hubPort: number;
  groupTabs: boolean;
  showPointer: boolean;
  domainRules: DomainRules;
}

type ConnectionState = 'disconnected' | 'connecting' | 'pending' | 'connected';

let config: StoredConfig = {
  profileId: '',
  alias: '',
  hubHost: DEFAULT_HUB_HOST,
  hubPort: DEFAULT_HUB_PORT,
  groupTabs: true,
  showPointer: true,
  domainRules: { ...DEFAULT_DOMAIN_RULES },
};

let ws: WebSocket | undefined;
let connState: ConnectionState = 'disconnected';
let pairingCode: string | undefined;
let pairingExpiresAt: number | undefined;
let isDefaultProfile = false;
let paused = false;
let lastError: string | undefined;
let reconnectAttempt = 0;
let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
const controlledTabs = new Set<number>();
const tabIdleTimers = new Map<number, ReturnType<typeof setTimeout>>();
/** Auto-release a controlled tab only after prolonged inactivity (safety net if agent forgets detach). */
const TAB_AUTO_RELEASE_MS = 120_000;

const cdp = new CdpManager((tabId, consoleEntry, networkError) => {
  if (connState !== 'connected') return;
  sendHub({
    type: 'ext:diagnostics',
    tabId,
    console: consoleEntry,
    networkError,
  });
});

async function sendOverlay(tabId: number, state: OverlayState): Promise<void> {
  await chrome.tabs.sendMessage(tabId, { type: 'nya:overlay', state }).catch(() => {});
}

function touchTabActivity(tabId: number): void {
  const prev = tabIdleTimers.get(tabId);
  if (prev) clearTimeout(prev);
  if (!controlledTabs.has(tabId)) return;
  const timer = setTimeout(() => {
    tabIdleTimers.delete(tabId);
    if (controlledTabs.has(tabId) && !paused) {
      void releaseTab(tabId);
    }
  }, TAB_AUTO_RELEASE_MS);
  tabIdleTimers.set(tabId, timer);
}

async function setTabIdleOverlay(tabId: number): Promise<void> {
  if (!controlledTabs.has(tabId)) return;
  touchTabActivity(tabId);
  await sendOverlay(tabId, {
    mode: 'active',
    alias: config.alias,
    label: paused ? '已暂停 · 等待恢复' : 'AI 控制中 · 等待下一步…',
    paused,
    idle: true,
    showBorder: config.showPointer,
  });
}

async function releaseTab(tabId: number): Promise<void> {
  const prev = tabIdleTimers.get(tabId);
  if (prev) {
    clearTimeout(prev);
    tabIdleTimers.delete(tabId);
  }
  const existed = controlledTabs.delete(tabId);
  await cdp.detach(tabId);
  await sendOverlay(tabId, { mode: 'hidden' });
  if (existed) {
    pushStateToHub();
    broadcastState();
  }
}

function detectBrowser(): BrowserKind {
  const ua = navigator.userAgent || '';
  if (ua.includes('Edg/')) return 'edge';
  if ((navigator as unknown as { brave?: unknown }).brave) return 'brave';
  if (ua.includes('Arc/')) return 'arc';
  if (ua.includes('Chrome/')) return 'chrome';
  return 'chromium';
}

async function loadConfig(): Promise<StoredConfig> {
  const raw = await chrome.storage.local.get([
    'profileId',
    'alias',
    'token',
    'hubHost',
    'hubPort',
    'groupTabs',
    'showPointer',
    'domainRules',
  ]);
  let dirty = false;
  if (!raw.profileId) {
    raw.profileId = crypto.randomUUID();
    dirty = true;
  }
  config = {
    profileId: String(raw.profileId),
    alias: typeof raw.alias === 'string' ? raw.alias : '',
    token: typeof raw.token === 'string' ? raw.token : undefined,
    hubHost: typeof raw.hubHost === 'string' ? raw.hubHost : DEFAULT_HUB_HOST,
    hubPort: typeof raw.hubPort === 'number' ? raw.hubPort : DEFAULT_HUB_PORT,
    groupTabs: typeof raw.groupTabs === 'boolean' ? raw.groupTabs : true,
    showPointer: typeof raw.showPointer === 'boolean' ? raw.showPointer : true,
    domainRules: raw.domainRules
      ? {
          protectSensitive: raw.domainRules.protectSensitive ?? true,
          allowlist: Array.isArray(raw.domainRules.allowlist) ? raw.domainRules.allowlist : [],
          blocklist: Array.isArray(raw.domainRules.blocklist) ? raw.domainRules.blocklist : [],
        }
      : { ...DEFAULT_DOMAIN_RULES },
  };
  if (dirty) {
    await chrome.storage.local.set({ profileId: config.profileId });
  }
  return config;
}

async function saveConfig(patch: Partial<StoredConfig>): Promise<void> {
  config = { ...config, ...patch };
  const toSet: Record<string, unknown> = {};
  const toRemove: string[] = [];
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) toRemove.push(k);
    else toSet[k] = v;
  }
  if (Object.keys(toSet).length > 0) await chrome.storage.local.set(toSet);
  if (toRemove.length > 0) await chrome.storage.local.remove(toRemove);
}

function sendHub(msg: ExtToHubMessage): void {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(msg));
  }
}

function updateBadge(): void {
  if (paused) {
    void chrome.action.setBadgeText({ text: 'II' });
    void chrome.action.setBadgeBackgroundColor({ color: '#F59E0B' });
  } else if (connState === 'connected') {
    void chrome.action.setBadgeText({ text: 'ON' });
    void chrome.action.setBadgeBackgroundColor({ color: '#10B981' });
  } else if (connState === 'pending') {
    void chrome.action.setBadgeText({ text: 'PAIR' });
    void chrome.action.setBadgeBackgroundColor({ color: '#6366F1' });
  } else {
    void chrome.action.setBadgeText({ text: '' });
  }
}

async function getPopupState() {
  const tabs = await chrome.tabs.query({}).catch(() => []);
  const controlled = tabs
    .filter((t) => t.id !== undefined && controlledTabs.has(t.id))
    .map((t) => ({ tabId: t.id!, title: t.title || t.url || 'Tab', url: t.url || '' }));
  return {
    connState,
    profileId: config.profileId,
    alias: config.alias,
    isDefault: isDefaultProfile,
    pairingCode,
    pairingExpiresAt,
    paused,
    lastError,
    hubHost: config.hubHost,
    hubPort: config.hubPort,
    groupTabs: config.groupTabs,
    showPointer: config.showPointer,
    domainRules: config.domainRules,
    controlledTabs: controlled,
    extensionId: chrome.runtime.id,
  };
}

function broadcastState(): void {
  updateBadge();
  void getPopupState().then((state) => {
    chrome.runtime.sendMessage({ type: 'bg:state', state }).catch(() => {});
  });
}

function pushStateToHub(): void {
  if (connState !== 'connected') return;
  void chrome.tabs.query({}).then((tabs) => {
    sendHub({
      type: 'ext:state_update',
      alias: config.alias,
      paused,
      activeTabCount: tabs.length,
      controlledTabIds: Array.from(controlledTabs),
    });
  });
}

function scheduleReconnect(): void {
  if (reconnectTimer) clearTimeout(reconnectTimer);
  const delay = Math.min(1_000 * Math.pow(1.6, reconnectAttempt), 20_000);
  reconnectAttempt += 1;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = undefined;
    void connectToHub();
  }, delay);
}

async function ensureReconnectAlarm(): Promise<void> {
  const existing = await chrome.alarms.get(RECONNECT_ALARM_NAME);
  if (!existing) {
    chrome.alarms.create(RECONNECT_ALARM_NAME, { periodInMinutes: RECONNECT_ALARM_PERIOD_MIN });
  }
}

async function connectToHub(): Promise<void> {
  if (!config.profileId) await loadConfig();
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    return;
  }

  connState = 'connecting';
  lastError = undefined;
  broadcastState();

  const url = `ws://${config.hubHost}:${config.hubPort}/ext`;
  let socket: WebSocket;
  try {
    socket = new WebSocket(url);
  } catch (err) {
    connState = 'disconnected';
    lastError = err instanceof Error ? err.message : String(err);
    broadcastState();
    scheduleReconnect();
    return;
  }

  ws = socket;

  socket.onopen = () => {
    if (ws !== socket) return;
    reconnectAttempt = 0;
    const manifest = chrome.runtime.getManifest();
    sendHub({
      type: 'ext:hello',
      protocolVersion: PROTOCOL_VERSION,
      profileId: config.profileId,
      alias: config.alias,
      browser: detectBrowser(),
      extensionVersion: manifest.version,
      token: config.token,
    });
  };

  socket.onmessage = (event) => {
    if (ws !== socket) return;
    let msg: HubToExtMessage;
    try {
      msg = JSON.parse(String(event.data)) as HubToExtMessage;
    } catch {
      return;
    }
    void handleHubMessage(msg);
  };

  socket.onerror = () => {
    if (ws !== socket) return;
    lastError = `Cannot reach Hub at ${config.hubHost}:${config.hubPort}`;
  };

  socket.onclose = () => {
    if (ws !== socket) return;
    ws = undefined;
    connState = 'disconnected';
    broadcastState();
    scheduleReconnect();
  };
}

async function handleHubMessage(msg: HubToExtMessage): Promise<void> {
  switch (msg.type) {
    case 'hub:ping':
      sendHub({ type: 'ext:pong', ts: msg.ts });
      return;

    case 'hub:welcome':
      if (msg.alias && msg.alias !== config.alias) {
        await saveConfig({ alias: msg.alias });
      }
      if (msg.domainRules) {
        await saveConfig({ domainRules: msg.domainRules });
      }
      isDefaultProfile = msg.isDefault;
      if (msg.status === 'authenticated') {
        connState = 'connected';
        pairingCode = undefined;
        pairingExpiresAt = undefined;
        pushStateToHub();
      } else {
        connState = 'pending';
        pairingCode = msg.pairingCode;
        pairingExpiresAt = msg.pairingExpiresAt;
      }
      broadcastState();
      return;

    case 'hub:paired':
      await saveConfig({ token: msg.token, alias: msg.alias });
      isDefaultProfile = msg.isDefault;
      connState = 'connected';
      pairingCode = undefined;
      pairingExpiresAt = undefined;
      pushStateToHub();
      broadcastState();
      return;

    case 'hub:revoked':
      await saveConfig({ token: undefined });
      connState = 'disconnected';
      lastError = msg.reason || 'Pairing revoked';
      broadcastState();
      return;

    case 'hub:error':
      lastError = msg.message;
      broadcastState();
      return;

    case 'hub:rpc_request':
      try {
        const result = await dispatchRpc(msg.method, msg.params ?? {});
        sendHub({ type: 'ext:rpc_response', id: msg.id, ok: true, result });
      } catch (err) {
        sendHub({
          type: 'ext:rpc_response',
          id: msg.id,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return;
  }
}

async function resolveTab(tabId?: number): Promise<chrome.tabs.Tab> {
  if (tabId !== undefined) {
    const tab = await chrome.tabs.get(tabId);
    if (!tab) throw new Error(`Tab ${tabId} not found.`);
    return tab;
  }
  const active = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (active[0]) return active[0];
  const any = await chrome.tabs.query({ active: true });
  if (any[0]) return any[0];
  throw new Error('No active browser tab found.');
}

async function markTabControlled(tab: chrome.tabs.Tab): Promise<void> {
  if (tab.id === undefined) return;
  controlledTabs.add(tab.id);
  touchTabActivity(tab.id);
  if (config.groupTabs && tab.windowId !== undefined && tab.groupId === -1) {
    try {
      const groups = await chrome.tabGroups.query({ windowId: tab.windowId, title: 'NyaBridge' });
      if (groups[0]) {
        await chrome.tabs.group({ groupId: groups[0].id, tabIds: [tab.id] });
      } else {
        const groupId = await chrome.tabs.group({ tabIds: [tab.id] });
        await chrome.tabGroups.update(groupId, { title: 'NyaBridge', color: 'purple' });
      }
    } catch {
      // Ignore if tabGroups is unavailable or tab cannot be grouped.
    }
  }
}

async function ensureContentScript(tabId: number): Promise<void> {
  try {
    const res = await chrome.tabs.sendMessage(tabId, { type: 'nya:ping' });
    if (res?.ok) return;
  } catch {
    // Not injected yet.
  }
  await chrome.scripting.executeScript({
    target: { tabId },
    files: ['content.js'],
  });
}

function assertTabUrlAllowed(url: string | undefined): void {
  if (!url) return;
  const check = checkUrlAllowed(url, config.domainRules);
  if (!check.allowed) {
    throw new Error(check.reason || `URL blocked: ${url}`);
  }
}

function describeAction(action: BatchAction): string {
  const target =
    action.text ||
    action.label ||
    action.placeholder ||
    (action.ref !== undefined ? `#${action.ref}` : '') ||
    action.role ||
    (action.selector ? action.selector.slice(0, 24) : '');
  const quote = (s: string) => {
    const t = s.length > 22 ? s.slice(0, 21) + '…' : s;
    return `「${t}」`;
  };
  switch (action.op) {
    case 'navigate': {
      const u = action.url ?? action.value ?? '';
      try {
        return `正在打开 ${new URL(u).hostname}`;
      } catch {
        return '正在打开网页…';
      }
    }
    case 'click':
      return target ? `正在点击 ${quote(target)}` : '正在点击元素';
    case 'fill':
      return action.value ? `正在输入 ${quote(action.value)}` : '正在输入内容';
    case 'select':
      return action.value ? `正在选择 ${quote(action.value)}` : '正在选择下拉项';
    case 'press':
      return `正在按下 ${action.key ?? action.value ?? 'Enter'}`;
    case 'scroll':
      return `正在向${action.direction === 'up' ? '上' : action.direction === 'left' ? '左' : action.direction === 'right' ? '右' : '下'}滚动`;
    case 'wait_for':
      return target ? `正在等待 ${quote(target)}` : '正在等待页面就绪…';
    case 'hover':
      return target ? `正在悬停 ${quote(target)}` : '正在悬停元素';
    case 'check':
      return target ? `正在勾选 ${quote(target)}` : '正在勾选';
    case 'uncheck':
      return target ? `正在取消勾选 ${quote(target)}` : '正在取消勾选';
    case 'clear':
      return '正在清空输入框';
    case 'sleep':
      return '正在等待页面响应…';
    default:
      return `正在执行 ${action.op}`;
  }
}

async function takeSnapshot(
  tabId: number,
  scopeSelector?: string,
  maxElements?: number,
  includeAllFrames = true
): Promise<SnapshotResult> {
  const tab = await resolveTab(tabId);
  assertTabUrlAllowed(tab.url);
  await markTabControlled(tab);
  await ensureContentScript(tab.id!);
  await sendOverlay(tab.id!, {
    mode: 'active',
    alias: config.alias,
    label: '正在读取页面结构…',
    showBorder: config.showPointer,
  });

  const res = await chrome.tabs.sendMessage(tab.id!, {
    type: 'nya:snapshot',
    scopeSelector,
    maxElements,
    includeAllFrames,
  });
  await setTabIdleOverlay(tab.id!);
  if (!res?.ok) throw new Error(res?.error || 'Snapshot failed');

  const s = res.snapshot;
  const header = [
    `SNAPSHOT_ID: ${s.snapshotId}`,
    `PROFILE: ${config.alias || config.profileId} | TAB: ${tab.id}`,
    `URL: ${s.url}`,
    `TITLE: ${s.title}`,
  ].join('\n');

  return {
    snapshotId: s.snapshotId,
    profileId: config.profileId,
    profileAlias: config.alias,
    tabId: tab.id!,
    url: s.url,
    title: s.title,
    timestamp: s.timestamp,
    elementCount: s.elementCount,
    truncated: s.truncated,
    text: s.textBody ? `${header}\n${s.textBody}` : `${header}\n(no interactive elements found)`,
  };
}

async function waitForTabComplete(tabId: number, timeoutMs = 20_000): Promise<void> {
  const current = await chrome.tabs.get(tabId);
  if (current.status === 'complete') return;

  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(listener);
      resolve();
    }, timeoutMs);
    const listener = (updatedId: number, info: chrome.tabs.TabChangeInfo) => {
      if (updatedId === tabId && info.status === 'complete') {
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(listener);
        resolve();
      }
    };
    chrome.tabs.onUpdated.addListener(listener);
  });
}

async function runBatch(params: Record<string, unknown>): Promise<BatchResult> {
  const actions = (params.actions as BatchAction[]) || [];
  const snapshotId = params.snapshotId as string | undefined;
  const returnSnapshot = Boolean(params.returnSnapshot);
  const scopeSelector = params.scopeSelector as string | undefined;

  const tab = await resolveTab(params.tabId as number | undefined);
  const tabId = tab.id!;
  await markTabControlled(tab);

  const results: BatchStepResult[] = [];
  let completedSteps = 0;

  try {
    await ensureContentScript(tabId);
    await chrome.tabs.sendMessage(tabId, { type: 'nya:reset_abort' }).catch(() => {});
  } catch {
    // First action might be navigate on an unscriptable blank page.
  }

  for (let i = 0; i < actions.length; i++) {
    if (paused) {
      return {
        ok: false,
        completedSteps,
        totalSteps: actions.length,
        failedStep: i + 1,
        pausedByUser: true,
        error: 'Paused by user',
        results,
      };
    }

    const action = actions[i];
    const t0 = Date.now();

    if (action.op === 'sleep') {
      const totalMs = Math.min(action.ms ?? 250, 15_000);
      const endAt = Date.now() + totalMs;
      while (Date.now() < endAt) {
        if (paused) {
          await sendOverlay(tabId, { mode: 'active', alias: config.alias, label: '已暂停', paused: true });
          return {
            ok: false,
            completedSteps,
            totalSteps: actions.length,
            failedStep: i + 1,
            pausedByUser: true,
            error: 'Paused by user',
            results,
          };
        }
        await new Promise((r) => setTimeout(r, Math.min(100, endAt - Date.now())));
      }
      // If a preceding click/press triggered navigation, wait briefly for completion.
      await waitForTabComplete(tabId, 5_000).catch(() => {});
      results.push({ step: i + 1, op: action.op, ok: true, durationMs: Date.now() - t0 });
      completedSteps += 1;
      continue;
    }

    if (action.op === 'navigate') {
      const targetUrl = action.url ?? action.value ?? '';
      const check = checkUrlAllowed(targetUrl, config.domainRules);
      if (!check.allowed) {
        return {
          ok: false,
          completedSteps,
          totalSteps: actions.length,
          failedStep: i + 1,
          takeoverRequired: check.sensitive,
          takeoverReason: check.sensitive ? check.reason : undefined,
          error: check.reason,
          results,
        };
      }
      await sendOverlay(tabId, {
        mode: 'active',
        alias: config.alias,
        label: `(${i + 1}/${actions.length}) ${describeAction(action)}`,
        showBorder: config.showPointer,
      });
      await chrome.tabs.update(tabId, { url: targetUrl });
      await waitForTabComplete(tabId, action.timeoutMs ?? 20_000);
      await ensureContentScript(tabId);
      results.push({ step: i + 1, op: action.op, ok: true, durationMs: Date.now() - t0, detail: targetUrl });
      completedSteps += 1;
      continue;
    }

    const freshTab = await chrome.tabs.get(tabId);
    assertTabUrlAllowed(freshTab.url);
    await ensureContentScript(tabId);
    await sendOverlay(tabId, {
      mode: 'active',
      alias: config.alias,
      label: `(${i + 1}/${actions.length}) ${describeAction(action)}`,
      paused: false,
      showBorder: config.showPointer,
    });

    const stepRes = await chrome.tabs
      .sendMessage(tabId, { type: 'nya:step', action, snapshotId, showPointer: config.showPointer })
      .catch(async (err) => {
        const message = err instanceof Error ? err.message : String(err);
        // Clicking/pressing Enter often triggers immediate navigation, closing the old page's port.
        if (
          (action.op === 'click' || action.op === 'press') &&
          /message channel is closed|back\/forward cache|Receiving end does not exist/i.test(message)
        ) {
          await waitForTabComplete(tabId, 10_000).catch(() => {});
          return { ok: true, detail: `${action.op} triggered navigation` };
        }
        return { ok: false, error: message };
      });

    if (stepRes?.ok && typeof stepRes.needsCdpText === 'string') {
      try {
        await cdp.insertText(tabId, stepRes.needsCdpText);
        stepRes.detail = `Inserted ${stepRes.needsCdpText.length} chars via CDP`;
      } catch (err) {
        stepRes.ok = false;
        stepRes.error = `CDP insertText fallback failed: ${err instanceof Error ? err.message : String(err)}`;
      }
    }

    if (!stepRes?.ok) {
      results.push({
        step: i + 1,
        op: action.op,
        ok: false,
        durationMs: Date.now() - t0,
        error: stepRes?.error || 'Step failed',
      });
      await setTabIdleOverlay(tabId);
      const currentSnapshot = await takeSnapshot(tabId, scopeSelector).catch(() => undefined);
      return {
        ok: false,
        completedSteps,
        totalSteps: actions.length,
        failedStep: i + 1,
        error: stepRes?.error || 'Step failed',
        results,
        currentSnapshot,
      };
    }

    results.push({
      step: i + 1,
      op: action.op,
      ok: true,
      durationMs: Date.now() - t0,
      detail: stepRes.detail,
    });
    completedSteps += 1;
  }

  let currentSnapshot: SnapshotResult | undefined;
  if (returnSnapshot) {
    await waitForTabComplete(tabId, 2_000).catch(() => {});
    currentSnapshot = await takeSnapshot(tabId, scopeSelector).catch(() => undefined);
  } else {
    await setTabIdleOverlay(tabId);
  }

  return {
    ok: true,
    completedSteps,
    totalSteps: actions.length,
    results,
    currentSnapshot,
  };
}

async function dispatchRpc(method: ExtRpcMethod, params: Record<string, unknown>): Promise<unknown> {
  switch (method) {
    case 'tabs.list': {
      const tabs = await chrome.tabs.query({});
      return tabs
        .filter((t) => t.id !== undefined)
        .map(
          (t): TabInfo => ({
            tabId: t.id!,
            profileId: config.profileId,
            profileAlias: config.alias,
            windowId: t.windowId,
            url: t.url || '',
            title: t.title || '',
            active: Boolean(t.active),
            controlled: controlledTabs.has(t.id!),
            status: t.status,
          })
        );
    }
    case 'tabs.create': {
      const url = (params.url as string) || 'about:blank';
      if (url !== 'about:blank') assertTabUrlAllowed(url);
      const tab = await chrome.tabs.create({ url, active: params.active !== false });
      await markTabControlled(tab);
      pushStateToHub();
      return {
        tabId: tab.id!,
        profileId: config.profileId,
        profileAlias: config.alias,
        windowId: tab.windowId,
        url: tab.url || url,
        title: tab.title || '',
        active: Boolean(tab.active),
        controlled: true,
      } satisfies TabInfo;
    }
    case 'tabs.activate': {
      const tab = await resolveTab(params.tabId as number);
      await chrome.tabs.update(tab.id!, { active: true });
      if (tab.windowId !== undefined) {
        await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
      }
      return {
        tabId: tab.id!,
        profileId: config.profileId,
        profileAlias: config.alias,
        windowId: tab.windowId,
        url: tab.url || '',
        title: tab.title || '',
        active: true,
        controlled: controlledTabs.has(tab.id!),
      } satisfies TabInfo;
    }
    case 'tabs.close': {
      const tabId = params.tabId as number;
      controlledTabs.delete(tabId);
      await chrome.tabs.remove(tabId);
      pushStateToHub();
      return { closed: true };
    }
    case 'tabs.detach': {
      const tabId = params.tabId as number;
      await releaseTab(tabId);
      return { detached: true };
    }
    case 'snapshot': {
      const tab = await resolveTab(params.tabId as number | undefined);
      return takeSnapshot(
        tab.id!,
        params.scopeSelector as string | undefined,
        params.maxElements as number | undefined,
        params.includeAllFrames !== false
      );
    }
    case 'batch':
      return runBatch(params);
    case 'screenshot': {
      const tab = await resolveTab(params.tabId as number | undefined);
      const tabId = tab.id!;
      assertTabUrlAllowed(tab.url);
      const wasControlled = controlledTabs.has(tabId);
      const format: 'png' | 'jpeg' = params.format === 'jpeg' ? 'jpeg' : 'png';
      const quality = typeof params.quality === 'number' ? params.quality : 85;
      const fullPage = Boolean(params.fullPage);
      const selector = params.selector as string | undefined;
      const ref = params.ref as number | undefined;

      // Focus tab first (for viewport capture) so rAF runs, then unconditionally hide overlay
      // (even if it lingered from before a Service Worker reload) and wait for compositor flush.
      const hideOverlayForShot = async () => {
        await sendOverlay(tabId, { mode: 'hidden', instant: true });
        await new Promise((r) => setTimeout(r, 40));
      };

      try {
        if (!fullPage && !selector && ref === undefined) {
          await chrome.tabs.update(tabId, { active: true });
          if (tab.windowId !== undefined) {
            await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
          }
          await hideOverlayForShot();
          try {
            const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, {
              format,
              quality: format === 'jpeg' ? quality : undefined,
            });
            const base64 = dataUrl.replace(/^data:image\/\w+;base64,/, '');
            return {
              tabId,
              mimeType: format === 'jpeg' ? 'image/jpeg' : 'image/png',
              base64,
            } satisfies ScreenshotResult;
          } catch {
            // Fallback to on-demand CDP screenshot if captureVisibleTab is denied or unavailable.
          }
        }

        let clip: { x: number; y: number; width: number; height: number; scale: number } | undefined;
        if (selector || ref !== undefined) {
          await ensureContentScript(tabId);
          const rectRes = await chrome.tabs.sendMessage(tabId, { type: 'nya:get_rect', selector, ref });
          if (!rectRes?.ok || !rectRes.rect) {
            throw new Error(rectRes?.error || 'Could not locate element for screenshot');
          }
          clip = {
            x: Math.max(0, rectRes.rect.x),
            y: Math.max(0, rectRes.rect.y),
            width: Math.max(1, rectRes.rect.width),
            height: Math.max(1, rectRes.rect.height),
            scale: 1,
          };
        }

        await hideOverlayForShot();
        const wasAttached = cdp.isAttached(tabId);
        try {
          return await cdp.captureScreenshot(tabId, { format, quality, fullPage, clip });
        } finally {
          if (!wasAttached) {
            await cdp.detach(tabId);
          }
        }
      } finally {
        if (wasControlled) {
          await setTabIdleOverlay(tabId);
        }
      }
    }
    case 'eval': {
      const tab = await resolveTab(params.tabId as number | undefined);
      const tabId = tab.id!;
      assertTabUrlAllowed(tab.url);
      await markTabControlled(tab);
      await ensureContentScript(tabId).catch(() => {});
      await sendOverlay(tabId, {
        mode: 'active',
        alias: config.alias,
        label: '正在读取页面数据…',
        showBorder: config.showPointer,
      });
      const expression = String(params.expression || '');
      const awaitPromise = params.awaitPromise !== false;
      const useCdp = Boolean(params.useCdp);

      try {
        if (useCdp) {
          return await cdp.evaluate(tabId, expression, awaitPromise);
        }

        try {
          const injected = await chrome.scripting.executeScript({
            target: { tabId },
            world: 'MAIN',
            args: [expression, awaitPromise],
            func: async (code: string, shouldAwait: boolean) => {
              try {
                const fn = new Function(`return (${code});`);
                let val = fn();
                if (shouldAwait && val && typeof val.then === 'function') {
                  val = await val;
                }
                return { ok: true, value: val };
              } catch (err) {
                return { ok: false, error: err instanceof Error ? err.message : String(err) };
              }
            },
          });
          const first = injected[0]?.result as EvalResult | undefined;
          if (first) {
            if (!first.ok && first.error && /unsafe-eval|Content Security Policy/i.test(first.error)) {
              return await cdp.evaluate(tabId, expression, awaitPromise);
            }
            return first;
          }
          return { ok: true, value: undefined } satisfies EvalResult;
        } catch (err) {
          return await cdp.evaluate(tabId, expression, awaitPromise).catch(() => ({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          }));
        }
      } finally {
        await setTabIdleOverlay(tabId);
      }
    }
    case 'diagnostics': {
      const tab = await resolveTab(params.tabId as number | undefined);
      const tabId = tab.id!;
      if (params.attachCdp) {
        await cdp.attach(tabId, true);
      }
      const maxBodyChars =
        typeof params.maxBodyChars === 'number' ? params.maxBodyChars : undefined;

      if (typeof params.requestId === 'string' && params.requestId.trim()) {
        const requestDetail = await cdp.getRequestDetail(
          tabId,
          params.requestId.trim(),
          maxBodyChars ?? 8_000
        );
        return {
          tabId,
          url: tab.url || '',
          cdpAttached: cdp.isAttached(tabId),
          requestDetail,
        };
      }

      const listed = cdp.listRequests(tabId, {
        includeAll: Boolean(params.includeAllRequests),
        urlFilter: typeof params.urlFilter === 'string' ? params.urlFilter : undefined,
        resourceTypes: Array.isArray(params.resourceTypes)
          ? (params.resourceTypes as string[])
          : undefined,
        includeBodies: Boolean(params.includeBodies),
        maxBodyChars,
        limit: typeof params.limit === 'number' ? params.limit : undefined,
      });

      if (params.clear) {
        cdp.clearRequests(tabId);
      }

      return {
        tabId,
        url: tab.url || '',
        cdpAttached: cdp.isAttached(tabId),
        networkErrors: listed.networkErrors,
        networkRequests: listed.networkRequests,
      };
    }
    case 'upload': {
      const tab = await resolveTab(params.tabId as number | undefined);
      const tabId = tab.id!;
      assertTabUrlAllowed(tab.url);
      const files = (params.files as string[]) || [];
      if (files.length === 0) throw new Error('No files provided for upload.');
      await ensureContentScript(tabId);
      const mark = await chrome.tabs.sendMessage(tabId, {
        type: 'nya:mark_upload',
        selector: params.selector,
        ref: params.ref,
      });
      if (!mark?.ok) throw new Error(mark?.error || 'Could not locate file input element');

      const wasAttached = cdp.isAttached(tabId);
      try {
        await cdp.setFileInputFiles(tabId, '[data-nya-upload-target="1"]', files);
        return { ok: true, fileCount: files.length };
      } finally {
        if (!wasAttached) await cdp.detach(tabId);
      }
    }
    case 'takeover.start': {
      const tab = await resolveTab(params.tabId as number | undefined);
      const tabId = tab.id!;
      await markTabControlled(tab);
      await chrome.tabs.update(tabId, { active: true });
      if (tab.windowId !== undefined) {
        await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
      }
      await ensureContentScript(tabId).catch(() => {});
      await sendOverlay(tabId, {
        mode: 'takeover',
        takeoverId: String(params.takeoverId || ''),
        reason: String(params.reason || '请手动完成当前步骤'),
        instructions: typeof params.instructions === 'string' ? params.instructions : undefined,
        alias: config.alias,
      });
      return { tabId };
    }
    case 'takeover.stop': {
      const tabId = params.tabId as number;
      if (tabId !== undefined) {
        if (controlledTabs.has(tabId)) await setTabIdleOverlay(tabId);
        else await sendOverlay(tabId, { mode: 'hidden' });
      }
      return { ok: true };
    }
    case 'config.update': {
      const patch: Partial<StoredConfig> = {};
      if (typeof params.alias === 'string' && params.alias.trim()) {
        patch.alias = params.alias.trim();
      }
      if (params.domainRules) {
        patch.domainRules = params.domainRules as DomainRules;
      }
      await saveConfig(patch);
      broadcastState();
      return { ok: true };
    }
    default:
      throw new Error(`RPC method "${method}" not yet implemented in extension`);
  }
}

async function setPaused(next: boolean): Promise<void> {
  paused = next;
  for (const tabId of controlledTabs) {
    if (paused) {
      await chrome.tabs.sendMessage(tabId, { type: 'nya:abort' }).catch(() => {});
      await sendOverlay(tabId, { mode: 'active', alias: config.alias, label: '已暂停 · 等待恢复', paused: true, idle: true });
    } else {
      await setTabIdleOverlay(tabId);
    }
  }
  pushStateToHub();
  broadcastState();
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== 'object') return;
  void (async () => {
    switch (msg.type) {
      case 'content:toggle_pause':
        await setPaused(!paused);
        sendResponse({ ok: true, paused });
        break;
      case 'content:detach_tab':
        if (sender.tab?.id !== undefined) {
          await releaseTab(sender.tab.id);
        }
        sendResponse({ ok: true });
        break;
      case 'content:takeover_resolved':
        sendHub({
          type: 'ext:takeover_resolved',
          takeoverId: String(msg.takeoverId || ''),
          tabId: sender.tab?.id ?? 0,
          resumed: Boolean(msg.resumed),
          cancelled: !msg.resumed,
        });
        sendResponse({ ok: true });
        break;
      case 'popup:unpair':
        await saveConfig({ token: undefined });
        if (ws) {
          try {
            ws.close();
          } catch {
            // ignore
          }
          ws = undefined;
        }
        await connectToHub();
        sendResponse(await getPopupState());
        break;
      case 'popup:get_state':
        sendResponse(await getPopupState());
        break;
      case 'popup:set_alias':
        if (typeof msg.alias === 'string' && msg.alias.trim()) {
          await saveConfig({ alias: msg.alias.trim() });
          pushStateToHub();
          broadcastState();
        }
        sendResponse(await getPopupState());
        break;
      case 'popup:toggle_pause':
        await setPaused(!paused);
        sendResponse(await getPopupState());
        break;
      case 'popup:reconnect':
        reconnectAttempt = 0;
        if (ws) {
          try {
            ws.close();
          } catch {
            // ignore
          }
          ws = undefined;
        }
        await connectToHub();
        sendResponse(await getPopupState());
        break;
      case 'popup:refresh_code':
        sendHub({ type: 'ext:request_pairing' });
        sendResponse(await getPopupState());
        break;
      case 'popup:update_settings': {
        const patch: Partial<StoredConfig> = {};
        if (typeof msg.hubPort === 'number' && msg.hubPort > 0 && msg.hubPort < 65536) {
          patch.hubPort = msg.hubPort;
        }
        if (typeof msg.groupTabs === 'boolean') patch.groupTabs = msg.groupTabs;
      if (typeof msg.showPointer === 'boolean') patch.showPointer = msg.showPointer;
        if (msg.domainRules) patch.domainRules = msg.domainRules as DomainRules;
        await saveConfig(patch);
        if (patch.domainRules) {
          sendHub({ type: 'ext:state_update', domainRules: config.domainRules });
        }
        broadcastState();
        sendResponse(await getPopupState());
        break;
      }
      case 'popup:focus_tab':
        if (typeof msg.tabId === 'number') {
          await chrome.tabs.update(msg.tabId, { active: true }).catch(() => {});
        }
        sendResponse({ ok: true });
        break;
    }
  })();
  return true;
});

chrome.tabs.onRemoved.addListener((tabId) => {
  const prev = tabIdleTimers.get(tabId);
  if (prev) {
    clearTimeout(prev);
    tabIdleTimers.delete(tabId);
  }
  if (controlledTabs.delete(tabId)) {
    pushStateToHub();
    broadcastState();
  }
});

chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.status === 'complete' && controlledTabs.has(tabId)) {
    void ensureContentScript(tabId)
      .then(() => setTabIdleOverlay(tabId))
      .catch(() => {});
  }
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === RECONNECT_ALARM_NAME) {
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      void connectToHub();
    }
  }
});

chrome.runtime.onInstalled.addListener(() => {
  void loadConfig().then(async () => {
    await ensureReconnectAlarm();
    await connectToHub();
  });
});

chrome.runtime.onStartup.addListener(() => {
  void loadConfig().then(async () => {
    await ensureReconnectAlarm();
    await connectToHub();
  });
});

void loadConfig().then(async () => {
  await ensureReconnectAlarm();
  await connectToHub();
});
