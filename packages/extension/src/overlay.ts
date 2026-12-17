export type OverlayState =
  | { mode: 'hidden' }
  | { mode: 'active'; label: string; alias?: string; paused?: boolean }
  | { mode: 'takeover'; takeoverId: string; reason: string; instructions?: string; alias?: string };

const HOST_ID = '__nya_browser_bridge_overlay_host__';

export class StatusOverlay {
  private host?: HTMLDivElement;
  private shadow?: ShadowRoot;
  private container?: HTMLDivElement;
  private currentTakeoverId?: string;
  private onPauseClick: () => void;
  private onTakeoverResolve: (takeoverId: string, resumed: boolean) => void;

  constructor(opts: {
    onPauseClick: () => void;
    onTakeoverResolve: (takeoverId: string, resumed: boolean) => void;
  }) {
    this.onPauseClick = opts.onPauseClick;
    this.onTakeoverResolve = opts.onTakeoverResolve;
  }

  private ensureMounted(): HTMLDivElement | undefined {
    if (this.host && this.host.isConnected && this.container) {
      return this.container;
    }
    const existing = document.getElementById(HOST_ID);
    if (existing) existing.remove();

    const parent = document.documentElement || document.body;
    if (!parent) return undefined;

    const host = document.createElement('div');
    host.id = HOST_ID;
    host.style.cssText =
      'position:fixed !important;top:0 !important;left:0 !important;right:0 !important;z-index:2147483647 !important;pointer-events:none !important;display:flex !important;justify-content:center !important;padding:8px 12px !important;';

    const shadow = host.attachShadow({ mode: 'closed' });
    const style = document.createElement('style');
    style.textContent = `
      * { box-sizing: border-box; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
      .pill {
        pointer-events: auto;
        display: inline-flex;
        align-items: center;
        gap: 10px;
        background: rgba(15, 17, 23, 0.92);
        color: #f3f4f6;
        border: 1px solid rgba(99, 102, 241, 0.55);
        box-shadow: 0 6px 24px rgba(0, 0, 0, 0.35);
        backdrop-filter: blur(8px);
        border-radius: 999px;
        padding: 5px 12px;
        font-size: 12px;
        line-height: 1.3;
        max-width: 92vw;
      }
      .pill.paused { border-color: rgba(245, 158, 11, 0.75); }
      .pill.takeover {
        border-radius: 12px;
        padding: 10px 14px;
        border-color: rgba(245, 158, 11, 0.9);
        background: rgba(24, 18, 10, 0.96);
        flex-wrap: wrap;
      }
      .dot {
        width: 8px;
        height: 8px;
        border-radius: 50%;
        background: #10b981;
        flex-shrink: 0;
        animation: pulse 1.6s infinite;
      }
      .pill.paused .dot, .pill.takeover .dot {
        background: #f59e0b;
        animation: none;
      }
      @keyframes pulse {
        0%, 100% { opacity: 1; }
        50% { opacity: 0.4; }
      }
      .alias {
        font-weight: 600;
        color: #a5b4fc;
        font-size: 11px;
        background: rgba(99, 102, 241, 0.2);
        padding: 1px 6px;
        border-radius: 999px;
      }
      .text {
        color: #e5e7eb;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
        max-width: 420px;
      }
      .takeover-body {
        display: flex;
        flex-direction: column;
        gap: 2px;
      }
      .takeover-title {
        font-weight: 600;
        color: #fde68a;
        font-size: 13px;
      }
      .takeover-sub {
        color: #d1d5db;
        font-size: 12px;
        max-width: 420px;
      }
      .actions {
        display: inline-flex;
        gap: 6px;
        margin-left: 4px;
      }
      button {
        border: none;
        border-radius: 999px;
        padding: 4px 10px;
        font-size: 11px;
        font-weight: 600;
        cursor: pointer;
        transition: opacity 0.15s;
      }
      button:hover { opacity: 0.9; }
      .btn-pause { background: #374151; color: #f9fafb; }
      .btn-resume { background: #10b981; color: #052e16; }
      .btn-cancel { background: #4b5563; color: #f3f4f6; }
    `;

    const container = document.createElement('div');
    shadow.appendChild(style);
    shadow.appendChild(container);
    parent.appendChild(host);

    this.host = host;
    this.shadow = shadow;
    this.container = container;
    return container;
  }

  render(state: OverlayState): void {
    if (state.mode === 'hidden') {
      this.currentTakeoverId = undefined;
      if (this.host) {
        this.host.remove();
        this.host = undefined;
        this.shadow = undefined;
        this.container = undefined;
      }
      return;
    }

    const container = this.ensureMounted();
    if (!container) return;
    container.innerHTML = '';

    const pill = document.createElement('div');
    pill.className = 'pill';

    const dot = document.createElement('span');
    dot.className = 'dot';
    pill.appendChild(dot);

    if (state.alias) {
      const badge = document.createElement('span');
      badge.className = 'alias';
      badge.textContent = state.alias;
      pill.appendChild(badge);
    }

    if (state.mode === 'active') {
      if (state.paused) pill.classList.add('paused');
      const text = document.createElement('span');
      text.className = 'text';
      text.textContent = state.paused ? '已暂停 · 等待恢复' : state.label;
      pill.appendChild(text);

      const btn = document.createElement('button');
      btn.className = state.paused ? 'btn-resume' : 'btn-pause';
      btn.textContent = state.paused ? '恢复' : '暂停/接管';
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.onPauseClick();
      });
      pill.appendChild(btn);
    } else if (state.mode === 'takeover') {
      pill.classList.add('takeover');
      this.currentTakeoverId = state.takeoverId;

      const body = document.createElement('div');
      body.className = 'takeover-body';
      const title = document.createElement('div');
      title.className = 'takeover-title';
      title.textContent = `需要人工接管：${state.reason}`;
      body.appendChild(title);

      if (state.instructions) {
        const sub = document.createElement('div');
        sub.className = 'takeover-sub';
        sub.textContent = state.instructions;
        body.appendChild(sub);
      }
      pill.appendChild(body);

      const actions = document.createElement('div');
      actions.className = 'actions';

      const resumeBtn = document.createElement('button');
      resumeBtn.className = 'btn-resume';
      resumeBtn.textContent = '完成并继续';
      resumeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (this.currentTakeoverId) {
          this.onTakeoverResolve(this.currentTakeoverId, true);
        }
      });

      const cancelBtn = document.createElement('button');
      cancelBtn.className = 'btn-cancel';
      cancelBtn.textContent = '取消';
      cancelBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (this.currentTakeoverId) {
          this.onTakeoverResolve(this.currentTakeoverId, false);
        }
      });

      actions.appendChild(resumeBtn);
      actions.appendChild(cancelBtn);
      pill.appendChild(actions);
    }

    container.appendChild(pill);
  }
}
