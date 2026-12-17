interface PopupState {
  connState: 'disconnected' | 'connecting' | 'pending' | 'connected';
  profileId: string;
  alias: string;
  isDefault: boolean;
  pairingCode?: string;
  paused: boolean;
  lastError?: string;
  hubPort: number;
  controlledTabs: Array<{ tabId: number; title: string; url: string }>;
}

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const statusDot = $<HTMLSpanElement>('statusDot');
const statusText = $<HTMLSpanElement>('statusText');
const aliasInput = $<HTMLInputElement>('aliasInput');
const saveAliasBtn = $<HTMLButtonElement>('saveAliasBtn');
const reconnectBtn = $<HTMLButtonElement>('reconnectBtn');
const pairingCard = $<HTMLElement>('pairingCard');
const pairingCodeEl = $<HTMLSpanElement>('pairingCode');
const copyCodeBtn = $<HTMLButtonElement>('copyCodeBtn');
const refreshCodeBtn = $<HTMLButtonElement>('refreshCodeBtn');
const errorBox = $<HTMLElement>('errorBox');
const controlsSection = $<HTMLElement>('controlsSection');
const pauseBtn = $<HTMLButtonElement>('pauseBtn');
const tabsSection = $<HTMLElement>('tabsSection');
const tabCount = $<HTMLSpanElement>('tabCount');
const tabList = $<HTMLUListElement>('tabList');

let currentState: PopupState | undefined;

function render(state: PopupState): void {
  currentState = state;

  statusDot.className = 'dot';
  if (state.paused) {
    statusDot.classList.add('paused');
    statusText.textContent = '已暂停（人工接管中）';
  } else if (state.connState === 'connected') {
    statusDot.classList.add('connected');
    statusText.textContent = state.isDefault ? '已连接 · 默认' : '已连接';
  } else if (state.connState === 'pending') {
    statusDot.classList.add('pending');
    statusText.textContent = '等待配对授权';
  } else if (state.connState === 'connecting') {
    statusText.textContent = '连接 Hub 中…';
  } else {
    statusDot.classList.add('disconnected');
    statusText.textContent = '未连接（等待 Hub 启动）';
  }

  if (document.activeElement !== aliasInput) {
    aliasInput.value = state.alias || '';
  }

  if (state.connState === 'pending' && state.pairingCode) {
    pairingCard.classList.remove('hidden');
    pairingCodeEl.textContent = state.pairingCode;
  } else {
    pairingCard.classList.add('hidden');
  }

  if (state.lastError && state.connState !== 'connected') {
    errorBox.textContent = state.lastError;
    errorBox.classList.remove('hidden');
  } else {
    errorBox.classList.add('hidden');
  }

  if (state.connState === 'connected') {
    controlsSection.classList.remove('hidden');
    pauseBtn.textContent = state.paused ? '恢复自动化控制' : '暂停 / 人工接管';
    pauseBtn.classList.toggle('paused', state.paused);
  } else {
    controlsSection.classList.add('hidden');
  }

  if (state.controlledTabs.length > 0) {
    tabsSection.classList.remove('hidden');
    tabCount.textContent = String(state.controlledTabs.length);
    tabList.innerHTML = '';
    for (const t of state.controlledTabs) {
      const li = document.createElement('li');
      li.className = 'tab-item';
      li.textContent = t.title || t.url;
      li.title = t.url;
      li.addEventListener('click', () => {
        void chrome.runtime.sendMessage({ type: 'popup:focus_tab', tabId: t.tabId });
      });
      tabList.appendChild(li);
    }
  } else {
    tabsSection.classList.add('hidden');
  }
}

function send(msg: Record<string, unknown>): void {
  void chrome.runtime.sendMessage(msg).then((res) => {
    if (res && typeof res === 'object' && 'connState' in res) {
      render(res as PopupState);
    }
  });
}

saveAliasBtn.addEventListener('click', () => {
  send({ type: 'popup:set_alias', alias: aliasInput.value.trim() });
});

aliasInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') send({ type: 'popup:set_alias', alias: aliasInput.value.trim() });
});

reconnectBtn.addEventListener('click', () => send({ type: 'popup:reconnect' }));
refreshCodeBtn.addEventListener('click', () => send({ type: 'popup:refresh_code' }));
pauseBtn.addEventListener('click', () => send({ type: 'popup:toggle_pause' }));

copyCodeBtn.addEventListener('click', () => {
  if (!currentState?.pairingCode) return;
  void navigator.clipboard.writeText(currentState.pairingCode).then(() => {
    copyCodeBtn.textContent = '已复制';
    setTimeout(() => (copyCodeBtn.textContent = '复制'), 1200);
  });
});

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === 'bg:state' && msg.state) {
    render(msg.state as PopupState);
  }
});

send({ type: 'popup:get_state' });
