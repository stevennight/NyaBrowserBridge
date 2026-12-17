import type { BatchAction, DualLocator, SnapshotElement } from '@nya/shared';
import { StatusOverlay, type OverlayState } from './overlay';

interface ContentSnapshotPayload {
  snapshotId: string;
  url: string;
  title: string;
  timestamp: number;
  elementCount: number;
  truncated: boolean;
  elements: SnapshotElement[];
  textBody: string;
}

interface StepExecResponse {
  ok: boolean;
  detail?: string;
  error?: string;
  staleSnapshot?: boolean;
  needsCdpText?: string;
}

let snapshotCounter = 0;
let lastSnapshotId = '';
let lastSnapshotOriginPath = '';
const refMap = new Map<number, WeakRef<Element>>();
let aborted = false;

const overlay = new StatusOverlay({
  onPauseClick: () => {
    void chrome.runtime.sendMessage({ type: 'content:toggle_pause' });
  },
  onDetachClick: () => {
    void chrome.runtime.sendMessage({ type: 'content:detach_tab' });
  },
  onTakeoverResolve: (takeoverId, resumed) => {
    overlay.render({ mode: 'hidden' });
    void chrome.runtime.sendMessage({ type: 'content:takeover_resolved', takeoverId, resumed });
  },
});

window.addEventListener(
  'keydown',
  (e) => {
    if (e.altKey && e.shiftKey && (e.key === 'P' || e.key === 'p')) {
      void chrome.runtime.sendMessage({ type: 'content:toggle_pause' });
    }
  },
  true
);

const INTERACTIVE_SELECTOR = [
  'a[href]',
  'button',
  'input:not([type="hidden"])',
  'textarea',
  'select',
  '[role="button"]',
  '[role="link"]',
  '[role="textbox"]',
  '[role="checkbox"]',
  '[role="radio"]',
  '[role="tab"]',
  '[role="menuitem"]',
  '[role="combobox"]',
  '[role="listbox"]',
  '[role="switch"]',
  '[role="option"]',
  '[contenteditable="true"]',
  '[contenteditable=""]',
  '[onclick]',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

function getOriginPath(): string {
  try {
    const u = new URL(window.location.href);
    return u.origin + u.pathname;
  } catch {
    return window.location.href;
  }
}

function isVisible(el: Element): boolean {
  const htmlEl = el as HTMLElement;
  const view = el.ownerDocument?.defaultView || window;
  const style = view.getComputedStyle(el);
  if (style.display === 'none' || style.visibility === 'hidden') return false;
  if (parseFloat(style.opacity || '1') === 0) return false;
  if (htmlEl.hidden || el.getAttribute('aria-hidden') === 'true') return false;
  const rect = el.getBoundingClientRect();
  return rect.width > 0 || rect.height > 0;
}

interface CollectedNode {
  el: Element;
  inShadow: boolean;
  framePath?: string;
}

/**
 * Recursively collect interactive elements across open/nested Shadow DOMs
 * and accessible same-origin iframes.
 */
function collectInteractiveElements(
  root: ParentNode,
  opts: { includeAllFrames: boolean; inShadow?: boolean; framePath?: string; max?: number; out?: CollectedNode[] }
): CollectedNode[] {
  const out = opts.out ?? [];
  const max = opts.max ?? 500;
  const inShadow = opts.inShadow ?? false;
  const framePath = opts.framePath;

  const visit = (node: ParentNode, shadow: boolean, fPath?: string) => {
    if (out.length >= max) return;
    const children = node.children;
    if (!children) return;
    let frameIdx = 0;

    for (let i = 0; i < children.length; i++) {
      if (out.length >= max) return;
      const el = children[i];
      const tag = el.tagName;

      if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'TEMPLATE') {
        continue;
      }

      if (el.matches?.(INTERACTIVE_SELECTOR)) {
        out.push({ el, inShadow: shadow, framePath: fPath });
      }

      if (el.shadowRoot) {
        visit(el.shadowRoot, true, fPath);
      }

      if (opts.includeAllFrames && (tag === 'IFRAME' || tag === 'FRAME')) {
        const idx = frameIdx++;
        try {
          const iframeEl = el as HTMLIFrameElement;
          const doc = iframeEl.contentDocument;
          if (doc && doc.documentElement) {
            const nextPath = fPath ? `${fPath}.${idx}` : `f${idx}`;
            visit(doc.documentElement, false, nextPath);
          }
        } catch {
          // Cross-origin iframe: safely skip.
        }
      }

      if (el.children.length > 0) {
        visit(el, shadow, fPath);
      }
    }
  };

  visit(root, inShadow, framePath);
  return out;
}

/**
 * Query selector supporting ">>" Shadow DOM piercing (e.g. "my-dialog >> button.ok")
 * and automatic open Shadow DOM traversal fallback.
 */
function querySelectorAllDeep(selector: string, root: ParentNode = document): Element[] {
  const parts = selector
    .split('>>')
    .map((s) => s.trim())
    .filter(Boolean);

  if (parts.length > 1) {
    let currentRoots: ParentNode[] = [root];
    for (const part of parts) {
      const next: Element[] = [];
      for (const r of currentRoots) {
        next.push(...Array.from(r.querySelectorAll(part)));
        if ('shadowRoot' in r && (r as Element).shadowRoot) {
          next.push(...Array.from((r as Element).shadowRoot!.querySelectorAll(part)));
        }
      }
      if (next.length === 0) return [];
      currentRoots = next;
    }
    return currentRoots as Element[];
  }

  const direct = Array.from(root.querySelectorAll(selector));
  if (direct.length > 0) return direct;

  // Fallback: pierce open shadow roots and same-origin iframes.
  const results: Element[] = [];
  const walk = (node: ParentNode) => {
    const children = node.children;
    if (!children) return;
    for (let i = 0; i < children.length; i++) {
      const el = children[i];
      if (el.shadowRoot) {
        results.push(...Array.from(el.shadowRoot.querySelectorAll(selector)));
        walk(el.shadowRoot);
      }
      if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') {
        try {
          const doc = (el as HTMLIFrameElement).contentDocument;
          if (doc) {
            results.push(...Array.from(doc.querySelectorAll(selector)));
            walk(doc.documentElement);
          }
        } catch {
          // Cross-origin iframe.
        }
      }
      if (el.children.length > 0) walk(el);
    }
  };
  walk(root);
  return results;
}

function cleanText(raw: string | null | undefined, maxLen = 80): string {
  if (!raw) return '';
  const collapsed = raw.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxLen) return collapsed;
  return collapsed.slice(0, maxLen - 1) + '…';
}

function getAssociatedLabel(el: Element): string {
  const ariaLabel = el.getAttribute('aria-label');
  if (ariaLabel) return cleanText(ariaLabel, 60);

  const labelledBy = el.getAttribute('aria-labelledby');
  if (labelledBy) {
    const parts = labelledBy
      .split(/\s+/)
      .map((id) => document.getElementById(id)?.textContent?.trim())
      .filter(Boolean);
    if (parts.length > 0) return cleanText(parts.join(' '), 60);
  }

  const id = el.getAttribute('id');
  if (id) {
    const lbl = document.querySelector(`label[for="${CSS.escape(id)}"]`);
    if (lbl?.textContent) return cleanText(lbl.textContent, 60);
  }

  const parentLabel = el.closest('label');
  if (parentLabel) {
    const clone = parentLabel.cloneNode(true) as HTMLElement;
    clone.querySelectorAll('input,select,textarea').forEach((n) => n.remove());
    const t = cleanText(clone.textContent, 60);
    if (t) return t;
  }

  return '';
}

function formatElementLine(item: SnapshotElement): string {
  const parts: string[] = [`[${item.ref}]`];
  let head = item.tag;
  if (item.type && item.tag === 'input') head += `[${item.type}]`;
  if (item.role && item.role !== item.tag) head += `[role=${item.role}]`;
  parts.push(head);

  const label = item.ariaLabel || item.text;
  if (label) parts.push(JSON.stringify(label));
  if (item.placeholder) parts.push(`placeholder=${JSON.stringify(item.placeholder)}`);
  if (item.name) parts.push(`name=${JSON.stringify(item.name)}`);
  if (item.options && item.options.length > 0) {
    parts.push(`options=${JSON.stringify(item.options.slice(0, 12))}`);
  }
  if (item.checked !== undefined) parts.push(`checked=${item.checked}`);
  if (item.value !== undefined) parts.push(`val=${JSON.stringify(item.value)}`);
  if (item.disabled) parts.push('disabled');
  if (item.context) parts.push(`in=${JSON.stringify(item.context)}`);
  if (item.href) parts.push(`href=${JSON.stringify(item.href)}`);
  if (item.inShadow) parts.push('(shadow)');
  if (item.framePath) parts.push(`(frame:${item.framePath})`);
  return parts.join(' ');
}

function getContainerContext(el: Element, ownLabel: string): string {
  const ownLower = ownLabel.trim().toLowerCase();
  const isUseful = (raw: string): boolean => {
    const t = raw.trim();
    if (!t || t.length > 48) return false;
    if (t.toLowerCase() === ownLower) return false;
    return true;
  };

  let cur: Element | null = el.parentElement;
  for (let depth = 0; depth < 6 && cur; depth++, cur = cur.parentElement) {
    const tag = cur.tagName;
    if (tag === 'BODY' || tag === 'HTML' || tag === 'MAIN') break;

    // 1. Table row: prefer first non-empty non-button cell (td/th)
    if (tag === 'TR' || cur.getAttribute('role') === 'row') {
      const cells = cur.querySelectorAll(':scope > th, :scope > td, :scope > [role="cell"], :scope > [role="rowheader"]');
      for (const cell of cells) {
        if (cell.contains(el)) continue;
        const txt = cleanText((cell as HTMLElement).innerText || cell.textContent, 28);
        if (isUseful(txt)) return txt;
      }
      break;
    }

    // 2. Explicit heading or title/name element inside a compact card/item container
    const heading = cur.querySelector(
      'h1, h2, h3, h4, h5, h6, [class*="item-name"], [class*="title"], [class*="name"], [data-title]'
    );
    if (heading && !heading.contains(el) && !el.contains(heading)) {
      const txt = cleanText((heading as HTMLElement).innerText || heading.textContent, 28);
      if (isUseful(txt)) return txt;
    }

    // 3. Semantic card / listitem / fieldset / dialog boundary
    if (tag === 'FIELDSET') {
      const legend = cur.querySelector(':scope > legend');
      if (legend) {
        const txt = cleanText(legend.textContent, 28);
        if (isUseful(txt)) return txt;
      }
      break;
    }
    if (tag === 'ARTICLE' || tag === 'LI' || cur.getAttribute('role') === 'listitem') {
      // Grab first short direct text snippet excluding interactive descendants.
      const clone = cur.cloneNode(true) as HTMLElement;
      clone.querySelectorAll('button, input, select, textarea, script, style').forEach((n) => n.remove());
      const firstLine = (clone.textContent || '')
        .split(/\n+/)
        .map((s) => s.replace(/\s+/g, ' ').trim())
        .find((s) => isUseful(s));
      if (firstLine) return cleanText(firstLine, 28);
      break;
    }
  }
  return '';
}

function attachDuplicateContexts(items: SnapshotElement[], domNodes: Element[]): void {
  const sig = (item: SnapshotElement) =>
    `${item.tag}|${item.type || ''}|${(item.ariaLabel || item.text || '').toLowerCase()}|${(item.placeholder || '').toLowerCase()}`;

  const counts = new Map<string, number>();
  for (const item of items) {
    const k = sig(item);
    counts.set(k, (counts.get(k) || 0) + 1);
  }

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if ((counts.get(sig(item)) || 0) < 2) continue;
    const own = item.ariaLabel || item.text || item.placeholder || '';
    const ctx = getContainerContext(domNodes[i], own);
    if (ctx) item.context = ctx;
  }
}

function cleanHref(raw: string, maxLen = 48): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith('javascript:')) return '';
  if (trimmed.length <= maxLen) return trimmed;
  try {
    const u = new URL(trimmed, window.location.href);
    const compact = `${u.origin}${u.pathname}`;
    if (compact.length <= maxLen) return u.search ? `${compact}?…` : compact;
    return compact.slice(0, maxLen - 1) + '…';
  } catch {
    return trimmed.slice(0, maxLen - 1) + '…';
  }
}

function captureSnapshot(
  scopeSelector?: string,
  maxElements = 120,
  includeAllFrames = true
): ContentSnapshotPayload {
  const root: ParentNode = scopeSelector
    ? querySelectorAllDeep(scopeSelector, document)[0] ?? document
    : document;

  refMap.clear();
  snapshotCounter += 1;
  lastSnapshotId = `snap_${snapshotCounter}`;
  lastSnapshotOriginPath = getOriginPath();

  const candidates = collectInteractiveElements(root, {
    includeAllFrames,
    max: maxElements * 3,
  });
  const elements: SnapshotElement[] = [];
  const elementNodes: Element[] = [];
  let truncated = false;

  for (const { el, inShadow, framePath } of candidates) {
    if (!isVisible(el)) continue;
    if (elements.length >= maxElements) {
      truncated = true;
      break;
    }

    const ref = elements.length + 1;
    const tag = el.tagName.toLowerCase();
    const role = el.getAttribute('role') || undefined;
    const htmlInput = el as HTMLInputElement;
    const htmlSelect = el as HTMLSelectElement;
    const htmlAnchor = el as HTMLAnchorElement;
    const isContentEditable = (el as HTMLElement).isContentEditable;

    const item: SnapshotElement = {
      ref,
      tag: isContentEditable && tag !== 'input' && tag !== 'textarea' ? 'contenteditable' : tag,
      role,
      inShadow: inShadow || undefined,
      framePath,
    };

    const label = getAssociatedLabel(el);
    if (label) item.ariaLabel = label;

    if (tag === 'input') {
      item.type = (htmlInput.type || 'text').toLowerCase();
      if (htmlInput.placeholder) item.placeholder = cleanText(htmlInput.placeholder, 60);
      if (htmlInput.name) item.name = cleanText(htmlInput.name, 40);
      if (item.type === 'checkbox' || item.type === 'radio') {
        item.checked = htmlInput.checked;
      } else if (item.type === 'password') {
        item.value = htmlInput.value ? '•••' : '';
      } else {
        item.value = cleanText(htmlInput.value, 60);
      }
      if (htmlInput.disabled) item.disabled = true;
    } else if (tag === 'textarea') {
      const ta = el as HTMLTextAreaElement;
      if (ta.placeholder) item.placeholder = cleanText(ta.placeholder, 60);
      if (ta.name) item.name = cleanText(ta.name, 40);
      item.value = cleanText(ta.value, 60);
      if (ta.disabled) item.disabled = true;
    } else if (tag === 'select') {
      if (htmlSelect.name) item.name = cleanText(htmlSelect.name, 40);
      item.options = Array.from(htmlSelect.options).map((o) => cleanText(o.text, 40));
      const selected = htmlSelect.options[htmlSelect.selectedIndex];
      item.value = selected ? cleanText(selected.text, 40) : '';
      if (htmlSelect.disabled) item.disabled = true;
    } else if (isContentEditable) {
      item.value = cleanText(el.textContent, 60);
    } else {
      const txt = cleanText((el as HTMLElement).innerText || el.textContent, 80);
      if (txt) item.text = txt;
      if (tag === 'a') {
        if (!txt && !label) continue;
        if (htmlAnchor.href) {
          const shortHref = cleanHref(el.getAttribute('href') || '');
          if (shortHref) item.href = shortHref;
        }
      }
      if ((el as HTMLButtonElement).disabled) item.disabled = true;
    }

    refMap.set(ref, new WeakRef(el));
    elements.push(item);
    elementNodes.push(el);
  }

  attachDuplicateContexts(elements, elementNodes);

  const lines = elements.map(formatElementLine);
  if (truncated) {
    lines.push(`... (truncated at ${maxElements} elements; pass scopeSelector to narrow)`);
  }

  return {
    snapshotId: lastSnapshotId,
    url: window.location.href,
    title: document.title,
    timestamp: Date.now(),
    elementCount: elements.length,
    truncated,
    elements,
    textBody: lines.join('\n'),
  };
}

function getImplicitRole(el: Element): string {
  const explicit = el.getAttribute('role');
  if (explicit) return explicit.toLowerCase();
  const tag = el.tagName.toLowerCase();
  if (tag === 'button') return 'button';
  if (tag === 'a' && el.hasAttribute('href')) return 'link';
  if (tag === 'textarea') return 'textbox';
  if (tag === 'select') return 'combobox';
  if (tag === 'input') {
    const t = ((el as HTMLInputElement).type || 'text').toLowerCase();
    if (t === 'button' || t === 'submit' || t === 'reset') return 'button';
    if (t === 'checkbox') return 'checkbox';
    if (t === 'radio') return 'radio';
    return 'textbox';
  }
  return '';
}

function textMatches(haystack: string, needle: string, exact = false): boolean {
  const h = haystack.replace(/\s+/g, ' ').trim();
  const n = needle.replace(/\s+/g, ' ').trim();
  if (!n) return false;
  return exact ? h === n : h.toLowerCase().includes(n.toLowerCase());
}

function locateElement(
  loc: DualLocator,
  expectedSnapshotId?: string
): { element?: Element; error?: string; staleSnapshot?: boolean } {
  if (loc.ref !== undefined) {
    if (expectedSnapshotId && expectedSnapshotId !== lastSnapshotId) {
      return {
        error: `Stale snapshotId "${expectedSnapshotId}" (current is "${lastSnapshotId || 'none'}").`,
        staleSnapshot: true,
      };
    }
    if (lastSnapshotOriginPath && getOriginPath() !== lastSnapshotOriginPath) {
      return {
        error: `Page navigated since snapshot "${lastSnapshotId}". Ref [${loc.ref}] is stale.`,
        staleSnapshot: true,
      };
    }
    const el = refMap.get(loc.ref)?.deref();
    if (!el || !el.isConnected) {
      return {
        error: `Element ref [${loc.ref}] is no longer attached to the DOM.`,
        staleSnapshot: true,
      };
    }
    return { element: el };
  }

  let matches: Element[] = [];

  if (loc.selector) {
    try {
      const found = querySelectorAllDeep(loc.selector, document);
      matches = found.filter(isVisible);
      if (matches.length === 0) {
        matches = found;
      }
    } catch (err) {
      return { error: `Invalid CSS selector "${loc.selector}": ${String(err)}` };
    }
  } else {
    matches = collectInteractiveElements(document, { includeAllFrames: true, max: 1000 })
      .map((n) => n.el)
      .filter(isVisible);
  }

  if (loc.role) {
    const targetRole = loc.role.toLowerCase();
    matches = matches.filter((el) => getImplicitRole(el) === targetRole);
  }

  if (loc.placeholder) {
    matches = matches.filter((el) => {
      const ph = (el as HTMLInputElement).placeholder || el.getAttribute('placeholder') || '';
      return textMatches(ph, loc.placeholder!, loc.exact);
    });
  }

  if (loc.label) {
    matches = matches.filter((el) => textMatches(getAssociatedLabel(el), loc.label!, loc.exact));
  }

  if (loc.text) {
    const filtered = matches.filter((el) => {
      const t = (el as HTMLElement).innerText || el.textContent || getAssociatedLabel(el) || '';
      const val = (el as HTMLInputElement).value || '';
      return textMatches(t, loc.text!, loc.exact) || textMatches(val, loc.text!, loc.exact);
    });
    if (filtered.length === 0 && !loc.selector && !loc.role && !loc.placeholder && !loc.label) {
      // Fallback: search visible elements on the page for plain text match.
      const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_ELEMENT);
      let node: Node | null;
      while ((node = walker.nextNode())) {
        const el = node as Element;
        if (!isVisible(el)) continue;
        if (el.children.length > 0 && el.tagName !== 'BUTTON' && el.tagName !== 'A') continue;
        const txt = (el as HTMLElement).innerText || el.textContent || '';
        if (textMatches(txt, loc.text!, loc.exact)) {
          filtered.push(el);
        }
      }
    }
    matches = filtered;
  }

  if (matches.length === 0) {
    return { error: `No element matched locator: ${JSON.stringify(loc)}` };
  }

  const idx = loc.index ?? 0;
  if (idx >= matches.length) {
    return { error: `Matched ${matches.length} element(s), but index ${idx} is out of range.` };
  }

  return { element: matches[idx] };
}

/**
 * Set input/textarea/select value via native prototype setter so React, Vue,
 * Angular and Svelte controlled components update their internal state.
 */
function setNativeValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const view = el.ownerDocument?.defaultView || window;
  const proto =
    el.tagName === 'TEXTAREA'
      ? view.HTMLTextAreaElement.prototype
      : view.HTMLInputElement.prototype;
  const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
  if (descriptor?.set) {
    descriptor.set.call(el, value);
  } else {
    el.value = value;
  }
}

function setNativeChecked(el: HTMLInputElement, checked: boolean): void {
  const view = el.ownerDocument?.defaultView || window;
  const descriptor = Object.getOwnPropertyDescriptor(view.HTMLInputElement.prototype, 'checked');
  if (descriptor?.set) {
    descriptor.set.call(el, checked);
  } else {
    el.checked = checked;
  }
}

function setNativeSelectValue(el: HTMLSelectElement, value: string): boolean {
  const options = Array.from(el.options);
  const byValue = options.find((o) => o.value === value);
  const byText = options.find((o) => o.text.trim() === value.trim());
  const byTextCi = options.find((o) => o.text.trim().toLowerCase() === value.trim().toLowerCase());
  const chosen = byValue ?? byText ?? byTextCi;
  if (!chosen) return false;

  const view = el.ownerDocument?.defaultView || window;
  const descriptor = Object.getOwnPropertyDescriptor(view.HTMLSelectElement.prototype, 'value');
  if (descriptor?.set) {
    descriptor.set.call(el, chosen.value);
  } else {
    el.value = chosen.value;
  }
  el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
  el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
  return true;
}

function dispatchFillEvents(el: Element, value: string): void {
  const opts = { bubbles: true, composed: true, cancelable: true };
  el.dispatchEvent(new FocusEvent('focus', { bubbles: false, composed: true }));
  el.dispatchEvent(new FocusEvent('focusin', { bubbles: true, composed: true }));
  el.dispatchEvent(new KeyboardEvent('keydown', { ...opts, key: value.slice(-1) || 'Unidentified' }));
  try {
    el.dispatchEvent(
      new InputEvent('beforeinput', { ...opts, data: value, inputType: 'insertReplacementText' })
    );
  } catch {
    // ignore
  }
  try {
    el.dispatchEvent(
      new InputEvent('input', { bubbles: true, composed: true, data: value, inputType: 'insertReplacementText' })
    );
  } catch {
    el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
  }
  el.dispatchEvent(new KeyboardEvent('keyup', { ...opts, key: value.slice(-1) || 'Unidentified' }));
  el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
}

async function waitForCondition(action: BatchAction): Promise<StepExecResponse> {
  const timeoutMs = Math.min(action.timeoutMs ?? 5_000, 30_000);
  const start = Date.now();
  const wantHidden = Boolean(action.hidden);

  while (Date.now() - start <= timeoutMs) {
    if (aborted) return { ok: false, error: 'Aborted by user pause' };

    const hasLocator =
      action.ref !== undefined ||
      Boolean(action.selector) ||
      Boolean(action.role) ||
      Boolean(action.placeholder) ||
      Boolean(action.label);

    let found = false;
    if (hasLocator) {
      const res = locateElement(action);
      found = Boolean(res.element && isVisible(res.element));
    } else if (action.text) {
      const bodyText = document.body?.innerText || document.documentElement?.textContent || '';
      found = textMatches(bodyText, action.text, action.exact);
    } else {
      return { ok: false, error: 'wait_for requires text, selector, role, label, placeholder, or ref.' };
    }

    if ((wantHidden && !found) || (!wantHidden && found)) {
      return { ok: true, detail: wantHidden ? 'Condition disappeared' : 'Condition met' };
    }

    await new Promise((r) => setTimeout(r, 120));
  }

  return {
    ok: false,
    error: `Timed out after ${timeoutMs}ms waiting for ${wantHidden ? 'disappearance of ' : ''}${action.text || action.selector || action.role || 'element'}`,
  };
}

function getTopViewportRect(el: Element): { x: number; y: number; width: number; height: number } {
  const r = el.getBoundingClientRect();
  let x = r.x;
  let y = r.y;
  let win: Window | null = el.ownerDocument?.defaultView || null;
  while (win && win !== window) {
    try {
      const frameEl = win.frameElement;
      if (!frameEl) break;
      const fr = frameEl.getBoundingClientRect();
      x += fr.x;
      y += fr.y;
      win = win.parent;
    } catch {
      break;
    }
  }
  return { x, y, width: r.width, height: r.height };
}

const KEY_MAP: Record<string, { key: string; code: string; keyCode: number }> = {
  enter: { key: 'Enter', code: 'Enter', keyCode: 13 },
  tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
  escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
  esc: { key: 'Escape', code: 'Escape', keyCode: 27 },
  backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
  delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
  space: { key: ' ', code: 'Space', keyCode: 32 },
  ' ': { key: ' ', code: 'Space', keyCode: 32 },
  arrowup: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  arrowdown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  arrowleft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  arrowright: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  home: { key: 'Home', code: 'Home', keyCode: 36 },
  end: { key: 'End', code: 'End', keyCode: 35 },
  pageup: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
  pagedown: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
};

function parseKeySpec(spec: string): {
  key: string;
  code: string;
  keyCode: number;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  metaKey: boolean;
} {
  const parts = spec.split('+');
  const mainRaw = parts.pop() || 'Enter';
  const mods = new Set(parts.map((p) => p.trim().toLowerCase()));
  const ctrlKey = mods.has('control') || mods.has('ctrl');
  const shiftKey = mods.has('shift');
  const altKey = mods.has('alt') || mods.has('option');
  const metaKey = mods.has('meta') || mods.has('cmd') || mods.has('command');

  const lower = mainRaw.toLowerCase();
  const mapped = KEY_MAP[lower];
  if (mapped) {
    return { ...mapped, ctrlKey, shiftKey, altKey, metaKey };
  }
  if (/^f([1-9]|1[0-2])$/i.test(mainRaw)) {
    const n = Number(mainRaw.slice(1));
    return { key: `F${n}`, code: `F${n}`, keyCode: 111 + n, ctrlKey, shiftKey, altKey, metaKey };
  }
  if (mainRaw.length === 1) {
    const ch = mainRaw;
    if (/[a-zA-Z]/.test(ch)) {
      const upper = ch.toUpperCase();
      return { key: ch, code: `Key${upper}`, keyCode: upper.charCodeAt(0), ctrlKey, shiftKey, altKey, metaKey };
    }
    if (/[0-9]/.test(ch)) {
      return { key: ch, code: `Digit${ch}`, keyCode: ch.charCodeAt(0), ctrlKey, shiftKey, altKey, metaKey };
    }
    return { key: ch, code: '', keyCode: ch.charCodeAt(0), ctrlKey, shiftKey, altKey, metaKey };
  }
  return { key: mainRaw, code: mainRaw, keyCode: 0, ctrlKey, shiftKey, altKey, metaKey };
}

const OP_VERBS: Record<string, string> = {
  click: '点击',
  fill: '输入',
  select: '选择',
  hover: '悬停',
  check: '勾选',
  uncheck: '取消勾选',
  clear: '清空',
  press: '按键',
  scroll: '滚动',
};

async function executeStep(
  action: BatchAction,
  snapshotId?: string,
  showPointer = true
): Promise<StepExecResponse> {
  if (aborted) return { ok: false, error: 'Aborted by user pause' };

  if (action.op === 'sleep') {
    const ms = Math.min(action.ms ?? 250, 15_000);
    await new Promise((r) => setTimeout(r, ms));
    return { ok: !aborted, error: aborted ? 'Aborted by user pause' : undefined };
  }

  if (action.op === 'wait_for') {
    return waitForCondition(action);
  }

  if (action.op === 'scroll') {
    const amount = action.amount ?? 500;
    const dir = action.direction ?? 'down';
    const dx = dir === 'left' ? -amount : dir === 'right' ? amount : 0;
    const dy = dir === 'up' ? -amount : dir === 'down' ? amount : 0;
    if (action.ref !== undefined || action.selector) {
      const res = locateElement(action, snapshotId);
      if (!res.element) return { ok: false, error: res.error, staleSnapshot: res.staleSnapshot };
      res.element.scrollBy({ left: dx, top: dy, behavior: 'instant' });
    } else {
      window.scrollBy({ left: dx, top: dy, behavior: 'instant' });
    }
    return { ok: true, detail: `Scrolled ${dir} ${amount}px` };
  }

  if (action.op === 'press') {
    const rawKey = action.key ?? action.value ?? 'Enter';
    const parsed = parseKeySpec(rawKey);
    let target: Element = document.activeElement || document.body;
    if (action.ref !== undefined || action.selector || action.role || action.text) {
      const res = locateElement(action, snapshotId);
      if (!res.element) return { ok: false, error: res.error, staleSnapshot: res.staleSnapshot };
      target = res.element;
      (target as HTMLElement).focus?.();
    }
    const view = target.ownerDocument?.defaultView || window;
    const baseOpts: KeyboardEventInit = {
      key: parsed.key,
      code: parsed.code,
      keyCode: parsed.keyCode,
      which: parsed.keyCode,
      ctrlKey: parsed.ctrlKey,
      shiftKey: parsed.shiftKey,
      altKey: parsed.altKey,
      metaKey: parsed.metaKey,
      bubbles: true,
      cancelable: true,
      composed: true,
      view,
    };
    const keydownNotCanceled = target.dispatchEvent(new KeyboardEvent('keydown', baseOpts));
    if (parsed.key === 'Enter' || parsed.key.length === 1) {
      target.dispatchEvent(
        new KeyboardEvent('keypress', { ...baseOpts, charCode: parsed.keyCode })
      );
    }
    target.dispatchEvent(new KeyboardEvent('keyup', baseOpts));
    if (
      keydownNotCanceled &&
      parsed.key === 'Enter' &&
      !parsed.ctrlKey &&
      !parsed.metaKey &&
      !parsed.shiftKey &&
      (target.tagName === 'INPUT' ||
        (target.tagName === 'TEXTAREA' &&
          (target.getAttribute('role') === 'combobox' ||
            target.getAttribute('role') === 'searchbox' ||
            target.getAttribute('enterkeyhint') === 'search')))
    ) {
      const form = target.closest('form');
      if (form) form.requestSubmit?.();
    }
    return { ok: true, detail: `Pressed ${rawKey}` };
  }

  const located = locateElement(action, snapshotId);
  if (!located.element) {
    return { ok: false, error: located.error, staleSnapshot: located.staleSnapshot };
  }
  const el = located.element as HTMLElement;
  el.scrollIntoView?.({ block: 'center', inline: 'center', behavior: 'instant' });

  if (showPointer) {
    const isClickLike = action.op === 'click' || action.op === 'check' || action.op === 'uncheck';
    overlay.pointAt(getTopViewportRect(el), OP_VERBS[action.op] || action.op, {
      ripple: isClickLike,
    });
    // Brief visual beat so the pointer & highlight are perceptible before action/navigation.
    await new Promise((r) => setTimeout(r, isClickLike ? 110 : 50));
  }

  if (action.op === 'click') {
    el.focus?.();
    const mouseOpts = { bubbles: true, cancelable: true, composed: true, view: window };
    el.dispatchEvent(new PointerEvent('pointerdown', mouseOpts));
    el.dispatchEvent(new MouseEvent('mousedown', mouseOpts));
    el.dispatchEvent(new PointerEvent('pointerup', mouseOpts));
    el.dispatchEvent(new MouseEvent('mouseup', mouseOpts));
    el.click();
    return { ok: true, detail: `Clicked <${el.tagName.toLowerCase()}>` };
  }

  if (action.op === 'hover') {
    const mouseOpts = { bubbles: true, cancelable: true, composed: true, view: window };
    el.dispatchEvent(new PointerEvent('pointerover', mouseOpts));
    el.dispatchEvent(new MouseEvent('mouseover', mouseOpts));
    el.dispatchEvent(new PointerEvent('pointerenter', { ...mouseOpts, bubbles: false }));
    el.dispatchEvent(new MouseEvent('mouseenter', { ...mouseOpts, bubbles: false }));
    return { ok: true, detail: `Hovered <${el.tagName.toLowerCase()}>` };
  }

  if (action.op === 'clear') {
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
      el.focus();
      setNativeValue(el, '');
      dispatchFillEvents(el, '');
      return { ok: true };
    }
    if (el.isContentEditable) {
      el.focus();
      el.textContent = '';
      dispatchFillEvents(el, '');
      return { ok: true };
    }
    return { ok: false, error: `Element <${el.tagName.toLowerCase()}> cannot be cleared.` };
  }

  if (action.op === 'fill') {
    const val = action.value ?? '';
    const tag = el.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA') {
      el.focus();
      setNativeValue(el as HTMLInputElement | HTMLTextAreaElement, val);
      dispatchFillEvents(el, val);
      return { ok: true, detail: `Filled ${val.length} chars` };
    }
    if (tag === 'SELECT') {
      const ok = setNativeSelectValue(el as HTMLSelectElement, val);
      return ok ? { ok: true } : { ok: false, error: `Option "${val}" not found in <select>.` };
    }
    if (el.isContentEditable) {
      el.focus();
      const doc = el.ownerDocument || document;
      const view = doc.defaultView || window;
      const selection = view.getSelection();
      const range = doc.createRange();
      range.selectNodeContents(el);
      selection?.removeAllRanges();
      selection?.addRange(range);
      const inserted = doc.execCommand?.('insertText', false, val);
      if (inserted) {
        return { ok: true, detail: `Filled contenteditable (${val.length} chars)` };
      }
      return { ok: true, needsCdpText: val };
    }
    return { ok: false, error: `Element <${tag.toLowerCase()}> is not editable.` };
  }

  if (action.op === 'select') {
    if (!(el instanceof HTMLSelectElement)) {
      return { ok: false, error: `Element <${el.tagName.toLowerCase()}> is not a <select>.` };
    }
    const val = action.value ?? '';
    const ok = setNativeSelectValue(el, val);
    return ok ? { ok: true, detail: `Selected "${val}"` } : { ok: false, error: `Option "${val}" not found.` };
  }

  if (action.op === 'check' || action.op === 'uncheck') {
    const want = action.op === 'check';
    if (el instanceof HTMLInputElement && (el.type === 'checkbox' || el.type === 'radio')) {
      if (el.checked !== want) {
        setNativeChecked(el, want);
        el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
        el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
      }
      return { ok: true };
    }
    if (el.getAttribute('role') === 'checkbox' || el.getAttribute('role') === 'switch') {
      const current = el.getAttribute('aria-checked') === 'true';
      if (current !== want) el.click();
      return { ok: true };
    }
    return { ok: false, error: `Element <${el.tagName.toLowerCase()}> is not checkable.` };
  }

  return { ok: false, error: `Unsupported content step op: ${action.op}` };
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || typeof msg !== 'object') return;

  if (msg.type === 'nya:ping') {
    sendResponse({ ok: true });
    return;
  }

  if (msg.type === 'nya:abort') {
    aborted = true;
    sendResponse({ ok: true });
    return;
  }

  if (msg.type === 'nya:reset_abort') {
    aborted = false;
    sendResponse({ ok: true });
    return;
  }

  if (msg.type === 'nya:snapshot') {
    try {
      const snap = captureSnapshot(msg.scopeSelector, msg.maxElements, msg.includeAllFrames ?? true);
      sendResponse({ ok: true, snapshot: snap });
    } catch (err) {
      sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
    return;
  }

  if (msg.type === 'nya:step') {
    void executeStep(
      msg.action as BatchAction,
      msg.snapshotId as string | undefined,
      msg.showPointer !== false
    ).then(
      (res) => sendResponse(res),
      (err) => sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) })
    );
    return true;
  }

  if (msg.type === 'nya:get_rect') {
    const loc = locateElement({ ref: msg.ref, selector: msg.selector });
    if (!loc.element) {
      sendResponse({ ok: false, error: loc.error });
      return;
    }
    loc.element.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    const r = loc.element.getBoundingClientRect();
    sendResponse({
      ok: true,
      rect: { x: r.x, y: r.y, width: r.width, height: r.height, dpr: window.devicePixelRatio || 1 },
    });
    return;
  }

  if (msg.type === 'nya:mark_upload') {
    document.querySelectorAll('[data-nya-upload-target]').forEach((n) => {
      n.removeAttribute('data-nya-upload-target');
    });
    const loc = locateElement({ ref: msg.ref, selector: msg.selector });
    if (!loc.element) {
      sendResponse({ ok: false, error: loc.error });
      return;
    }
    loc.element.setAttribute('data-nya-upload-target', '1');
    sendResponse({ ok: true });
    return;
  }

  if (msg.type === 'nya:overlay') {
    const state = msg.state as OverlayState;
    overlay.render(state);
    if (state.mode === 'hidden' && state.instant) {
      let replied = false;
      const done = () => {
        if (replied) return;
        replied = true;
        sendResponse({ ok: true });
      };
      // Wait for two painted frames so the GPU compositor commits the hidden state before screenshot.
      const fallback = setTimeout(done, 100);
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          clearTimeout(fallback);
          done();
        });
      });
      return true;
    }
    sendResponse({ ok: true });
    return;
  }
});
