export type OverlayState =
  | { mode: 'hidden'; instant?: boolean }
  | { mode: 'active'; label: string; alias?: string; paused?: boolean; idle?: boolean; showBorder?: boolean }
  | { mode: 'takeover'; takeoverId: string; reason: string; instructions?: string; alias?: string };

export interface PointerRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

const HOST_ID = '__nya_browser_bridge_overlay_host__';

export class StatusOverlay {
  private host?: HTMLDivElement;
  private shadow?: ShadowRoot;
  private borderEl?: HTMLDivElement;
  private barWrap?: HTMLDivElement;
  private targetBox?: HTMLDivElement;
  private cursorEl?: HTMLDivElement;
  private cursorTag?: HTMLSpanElement;
  private rippleLayer?: HTMLDivElement;
  private currentTakeoverId?: string;
  private hideTimer?: ReturnType<typeof setTimeout>;
  private lastX = -100;
  private lastY = -100;
  private onPauseClick: () => void;
  private onDetachClick: () => void;
  private onTakeoverResolve: (takeoverId: string, resumed: boolean) => void;
  private lastMode: OverlayState['mode'] = 'hidden';

  constructor(opts: {
    onPauseClick: () => void;
    onDetachClick: () => void;
    onTakeoverResolve: (takeoverId: string, resumed: boolean) => void;
  }) {
    this.onPauseClick = opts.onPauseClick;
    this.onDetachClick = opts.onDetachClick;
    this.onTakeoverResolve = opts.onTakeoverResolve;
  }

  private ensureMounted(): boolean {
    if (this.host && this.host.isConnected && this.barWrap) {
      return true;
    }
    const existing = document.getElementById(HOST_ID);
    if (existing) existing.remove();

    const parent = document.documentElement || document.body;
    if (!parent) return false;

    const host = document.createElement('div');
    host.id = HOST_ID;
    host.style.cssText =
      'position:fixed !important;inset:0 !important;z-index:2147483647 !important;pointer-events:none !important;overflow:hidden !important;';

    const shadow = host.attachShadow({ mode: 'closed' });
    const style = document.createElement('style');
    style.textContent = `
      * { box-sizing: border-box; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
      .viewport-border {
        position: fixed;
        inset: 0;
        pointer-events: none;
        border: 3px solid rgba(99, 102, 241, 0.55);
        box-shadow: inset 0 0 18px rgba(79, 70, 229, 0.28);
        opacity: 0;
        transition: opacity 180ms ease;
      }
      .viewport-border.visible {
        opacity: 1;
        animation: borderGlow 2.4s ease-in-out infinite;
      }
      .viewport-border.paused {
        border-color: rgba(245, 158, 11, 0.7);
        box-shadow: inset 0 0 18px rgba(245, 158, 11, 0.22);
        animation: none;
      }
      @keyframes borderGlow {
        0%, 100% { border-color: rgba(99, 102, 241, 0.55); box-shadow: inset 0 0 16px rgba(79, 70, 229, 0.25); }
        50% { border-color: rgba(6, 182, 212, 0.72); box-shadow: inset 0 0 24px rgba(6, 182, 212, 0.28); }
      }
      .bar-wrap {
        position: fixed;
        top: 0;
        left: 0;
        right: 0;
        display: flex;
        justify-content: center;
        padding: 10px 12px;
        pointer-events: none;
      }
      .pill {
        pointer-events: auto;
        display: inline-flex;
        align-items: center;
        gap: 10px;
        background: rgba(15, 17, 23, 0.93);
        color: #f3f4f6;
        border: 1px solid rgba(99, 102, 241, 0.65);
        box-shadow: 0 8px 28px rgba(0, 0, 0, 0.38);
        backdrop-filter: blur(10px);
        border-radius: 999px;
        padding: 6px 14px;
        font-size: 12px;
        line-height: 1.3;
        max-width: 92vw;
        animation: slideDown 160ms cubic-bezier(0.22, 1, 0.36, 1);
      }
      @keyframes slideDown {
        from { opacity: 0; transform: translateY(-8px); }
        to { opacity: 1; transform: translateY(0); }
      }
      .pill.no-anim { animation: none; }
      .pill.idle { border-color: rgba(99, 102, 241, 0.45); }
      .pill.paused { border-color: rgba(245, 158, 11, 0.8); }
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
        box-shadow: 0 0 8px rgba(16, 185, 129, 0.8);
        animation: pulse 1.4s infinite;
      }
      .pill.paused .dot, .pill.takeover .dot {
        background: #f59e0b;
        box-shadow: none;
        animation: none;
      }
      @keyframes pulse {
        0%, 100% { opacity: 1; transform: scale(1); }
        50% { opacity: 0.45; transform: scale(0.85); }
      }
      .alias {
        font-weight: 600;
        color: #c7d2fe;
        font-size: 11px;
        background: rgba(99, 102, 241, 0.28);
        padding: 1px 7px;
        border-radius: 999px;
      }
      .text {
        color: #f3f4f6;
        font-weight: 500;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
        max-width: 460px;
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
      .btn-detach {
        background: transparent;
        color: #9ca3af;
        border: 1px solid rgba(156, 163, 175, 0.3);
        padding: 3px 8px;
      }
      .btn-detach:hover { color: #f3f4f6; border-color: rgba(243, 244, 246, 0.5); }

      .target-box {
        position: fixed;
        pointer-events: none;
        border: 2px solid #4f46e5;
        background: rgba(99, 102, 241, 0.12);
        box-shadow: 0 0 0 2px rgba(255, 255, 255, 0.65), 0 4px 16px rgba(79, 70, 229, 0.35);
        border-radius: 6px;
        opacity: 0;
        transition: left 110ms ease, top 110ms ease, width 110ms ease, height 110ms ease, opacity 120ms ease;
      }
      .target-box.visible { opacity: 1; }
      .target-box.idle { opacity: 0.4; border-style: dashed; }

      .cursor {
        position: fixed;
        left: 0;
        top: 0;
        pointer-events: none;
        opacity: 0;
        will-change: transform, opacity;
        transition: transform 140ms cubic-bezier(0.22, 1, 0.36, 1), opacity 140ms ease;
        filter: drop-shadow(0 3px 6px rgba(15, 23, 42, 0.45));
      }
      .cursor.visible { opacity: 1; }
      .cursor svg {
        display: block;
        width: 24px;
        height: 24px;
      }
      .cursor-tag {
        position: absolute;
        left: 18px;
        top: 16px;
        background: linear-gradient(135deg, #4f46e5, #06b6d4);
        color: #ffffff;
        font-size: 11px;
        font-weight: 600;
        padding: 2px 7px;
        border-radius: 999px;
        white-space: nowrap;
        box-shadow: 0 2px 8px rgba(15, 23, 42, 0.35);
      }

      .ripple {
        position: fixed;
        pointer-events: none;
        width: 14px;
        height: 14px;
        margin-left: -7px;
        margin-top: -7px;
        border-radius: 50%;
        border: 2.5px solid #4f46e5;
        background: rgba(99, 102, 241, 0.25);
        animation: rippleOut 380ms cubic-bezier(0.22, 1, 0.36, 1) forwards;
      }
      @keyframes rippleOut {
        from { transform: scale(0.6); opacity: 0.95; }
        to { transform: scale(3.2); opacity: 0; }
      }
    `;

    const borderEl = document.createElement('div');
    borderEl.className = 'viewport-border';

    const targetBox = document.createElement('div');
    targetBox.className = 'target-box';

    const rippleLayer = document.createElement('div');

    const cursorEl = document.createElement('div');
    cursorEl.className = 'cursor';
    cursorEl.innerHTML = `
      <svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
        <defs>
          <linearGradient id="nyaCur" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0%" stop-color="#4F46E5"/>
            <stop offset="100%" stop-color="#06B6D4"/>
          </linearGradient>
        </defs>
        <path d="M4 2.5L20 11.2L12.8 13.4L9.2 20.5L4 2.5Z" fill="url(#nyaCur)" stroke="#FFFFFF" stroke-width="1.8" stroke-linejoin="round"/>
      </svg>
    `;
    const cursorTag = document.createElement('span');
    cursorTag.className = 'cursor-tag';
    cursorEl.appendChild(cursorTag);

    const barWrap = document.createElement('div');
    barWrap.className = 'bar-wrap';

    shadow.appendChild(style);
    shadow.appendChild(borderEl);
    shadow.appendChild(targetBox);
    shadow.appendChild(rippleLayer);
    shadow.appendChild(cursorEl);
    shadow.appendChild(barWrap);
    parent.appendChild(host);

    this.host = host;
    this.shadow = shadow;
    this.borderEl = borderEl;
    this.targetBox = targetBox;
    this.rippleLayer = rippleLayer;
    this.cursorEl = cursorEl;
    this.cursorTag = cursorTag;
    this.barWrap = barWrap;
    return true;
  }

  pointAt(rect: PointerRect, label: string, opts: { ripple?: boolean } = {}): void {
    if (!this.ensureMounted() || !this.targetBox || !this.cursorEl || !this.cursorTag) return;

    const pad = 2;
    const bx = Math.max(0, rect.x - pad);
    const by = Math.max(0, rect.y - pad);
    const bw = Math.max(8, rect.width + pad * 2);
    const bh = Math.max(8, rect.height + pad * 2);

    this.targetBox.style.left = `${bx}px`;
    this.targetBox.style.top = `${by}px`;
    this.targetBox.style.width = `${bw}px`;
    this.targetBox.style.height = `${bh}px`;
    this.targetBox.classList.remove('idle');
    this.targetBox.classList.add('visible');

    const cx = Math.min(Math.max(4, rect.x + rect.width / 2), window.innerWidth - 12);
    const cy = Math.min(Math.max(4, rect.y + rect.height / 2), window.innerHeight - 12);

    if (this.lastX < 0 || this.lastY < 0) {
      // Spawn slightly above-left so the first glide feels natural.
      this.cursorEl.style.transition = 'none';
      this.cursorEl.style.transform = `translate3d(${Math.max(0, cx - 40)}px, ${Math.max(0, cy - 30)}px, 0)`;
      void this.cursorEl.offsetWidth;
      this.cursorEl.style.transition = '';
    }

    this.lastX = cx;
    this.lastY = cy;
    this.cursorTag.textContent = label;
    this.cursorEl.style.transform = `translate3d(${cx}px, ${cy}px, 0)`;
    this.cursorEl.classList.add('visible');

    if (opts.ripple && this.rippleLayer) {
      const ripple = document.createElement('div');
      ripple.className = 'ripple';
      ripple.style.left = `${cx}px`;
      ripple.style.top = `${cy}px`;
      this.rippleLayer.appendChild(ripple);
      setTimeout(() => ripple.remove(), 420);
    }
  }

  clearPointer(): void {
    this.targetBox?.classList.remove('visible');
    this.cursorEl?.classList.remove('visible');
  }

  render(state: OverlayState): void {
    if (this.hideTimer) {
      clearTimeout(this.hideTimer);
      this.hideTimer = undefined;
    }

    if (state.mode === 'hidden') {
      this.currentTakeoverId = undefined;
      if (state.instant) {
        if (this.host) {
          this.host.style.setProperty('display', 'none', 'important');
        }
        return;
      }
      this.lastMode = 'hidden';
      this.clearPointer();
      this.borderEl?.classList.remove('visible', 'paused');
      if (this.barWrap) this.barWrap.innerHTML = '';
      this.hideTimer = setTimeout(() => {
        if (this.host) {
          this.host.remove();
          this.host = undefined;
          this.shadow = undefined;
          this.borderEl = undefined;
          this.barWrap = undefined;
          this.targetBox = undefined;
          this.cursorEl = undefined;
          this.cursorTag = undefined;
          this.rippleLayer = undefined;
          this.lastX = -100;
          this.lastY = -100;
        }
      }, 220);
      return;
    }

    if (!this.ensureMounted() || !this.barWrap || !this.borderEl) return;
    if (this.host) {
      this.host.style.removeProperty('display');
    }
    const wasSameMode = this.lastMode === state.mode;
    this.lastMode = state.mode;
    this.barWrap.innerHTML = '';

    const showBorder = state.mode === 'takeover' || state.showBorder !== false;
    this.borderEl.classList.toggle('visible', showBorder);
    this.borderEl.classList.toggle(
      'paused',
      state.mode === 'takeover' || (state.mode === 'active' && Boolean(state.paused))
    );

    const pill = document.createElement('div');
    pill.className = wasSameMode ? 'pill no-anim' : 'pill';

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
      if (state.idle) pill.classList.add('idle');
      if (this.targetBox) {
        this.targetBox.classList.toggle('idle', Boolean(state.idle || state.paused));
      }
      if (state.idle && this.cursorTag && this.cursorEl?.classList.contains('visible')) {
        this.cursorTag.textContent = state.paused ? '已暂停' : '待命';
      }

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

      const detachBtn = document.createElement('button');
      detachBtn.className = 'btn-detach';
      detachBtn.textContent = '释放';
      detachBtn.title = '结束 AI 控制并关闭提示';
      detachBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.onDetachClick();
      });
      pill.appendChild(detachBtn);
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

    this.barWrap.appendChild(pill);
  }
}
