export type BrowserKind = 'chrome' | 'edge' | 'brave' | 'arc' | 'chromium' | 'unknown';

export type ProfileStatus = 'online' | 'pending' | 'offline';

export interface ProfileInfo {
  profileId: string;
  alias: string;
  browser: BrowserKind;
  status: ProfileStatus;
  isDefault: boolean;
  activeTabCount: number;
  controlledTabIds: number[];
  paused: boolean;
  lastSeenAt: string;
  pairedAt?: string;
  /** Present only when status === 'pending' */
  pairingCode?: string;
  extensionVersion?: string;
}

export interface TabInfo {
  tabId: number;
  profileId: string;
  profileAlias: string;
  windowId: number;
  url: string;
  title: string;
  active: boolean;
  controlled: boolean;
  status?: string;
}

export interface SnapshotElement {
  ref: number;
  tag: string;
  type?: string;
  role?: string;
  text?: string;
  placeholder?: string;
  name?: string;
  ariaLabel?: string;
  value?: string;
  checked?: boolean;
  disabled?: boolean;
  href?: string;
  options?: string[];
  /** Nearest card/row/heading label attached only when multiple controls share the same label */
  context?: string;
  framePath?: string;
  inShadow?: boolean;
}

export interface SnapshotResult {
  snapshotId: string;
  profileId: string;
  profileAlias: string;
  tabId: number;
  url: string;
  title: string;
  timestamp: number;
  elementCount: number;
  truncated: boolean;
  /** Compact human/LLM-readable text representation */
  text: string;
}

export interface DualLocator {
  /** Snapshot numeric reference ID */
  ref?: number;
  /** CSS selector (supports >> for Shadow DOM piercing) */
  selector?: string;
  /** Visible text match (exact or substring) */
  text?: string;
  /** Exact text match flag (default false) */
  exact?: boolean;
  /** Input placeholder match */
  placeholder?: string;
  /** ARIA role (e.g. button, textbox, link, tab, menuitem) */
  role?: string;
  /** Accessible label (aria-label or associated <label>) */
  label?: string;
  /** 0-based index when multiple elements match */
  index?: number;
}

export type BatchActionOp =
  | 'navigate'
  | 'click'
  | 'fill'
  | 'select'
  | 'press'
  | 'scroll'
  | 'wait_for'
  | 'hover'
  | 'check'
  | 'uncheck'
  | 'clear'
  | 'sleep';

export interface BatchAction extends DualLocator {
  op: BatchActionOp;
  /** URL for navigate, text for fill, option value/label for select, key for press */
  value?: string;
  /** URL alias for navigate */
  url?: string;
  /** Key name alias for press (e.g. Enter, Escape, Tab) */
  key?: string;
  /** Scroll direction */
  direction?: 'up' | 'down' | 'left' | 'right';
  /** Scroll distance in pixels (default 500) */
  amount?: number;
  /** Timeout in ms for wait_for or navigate */
  timeoutMs?: number;
  /** Delay in ms for sleep */
  ms?: number;
  /** For wait_for: wait until element/text disappears */
  hidden?: boolean;
}

export interface BatchStepResult {
  step: number;
  op: BatchActionOp;
  ok: boolean;
  durationMs: number;
  detail?: string;
  error?: string;
}

export interface BatchResult {
  ok: boolean;
  completedSteps: number;
  totalSteps: number;
  failedStep?: number;
  error?: string;
  pausedByUser?: boolean;
  takeoverRequired?: boolean;
  takeoverReason?: string;
  results: BatchStepResult[];
  currentSnapshot?: SnapshotResult;
}

export interface DomainRules {
  /** Whether built-in high-sensitivity domain protection is enabled (default true) */
  protectSensitive: boolean;
  /** If non-empty, only matching domains are allowed */
  allowlist: string[];
  /** Always-blocked domain patterns (in addition to defaults when protectSensitive is true) */
  blocklist: string[];
}

export interface ConsoleEntry {
  level: 'log' | 'info' | 'warn' | 'error' | 'debug';
  message: string;
  timestamp: number;
  source?: string;
  line?: number;
}

export interface NetworkErrorEntry {
  requestId?: string;
  url: string;
  method: string;
  status: number;
  statusText?: string;
  errorText?: string;
  resourceType?: string;
  mimeType?: string;
  durationMs?: number;
  timestamp: number;
  hasRequestBody?: boolean;
  hasResponseBody?: boolean;
  requestHeaders?: Record<string, string>;
  responseHeaders?: Record<string, string>;
  requestBody?: string;
  responseBody?: string;
  responseBodyTruncated?: boolean;
}

export type NetworkRequestEntry = NetworkErrorEntry;

export interface DiagnosticsResult {
  tabId: number;
  url: string;
  console: ConsoleEntry[];
  networkErrors: NetworkErrorEntry[];
  networkRequests?: NetworkRequestEntry[];
  requestDetail?: NetworkRequestEntry;
  cdpAttached: boolean;
}

export interface ScreenshotResult {
  tabId: number;
  mimeType: 'image/png' | 'image/jpeg';
  base64: string;
  width?: number;
  height?: number;
}

export interface EvalResult {
  ok: boolean;
  value?: unknown;
  error?: string;
}

export interface TakeoverResult {
  resumed: boolean;
  cancelled?: boolean;
  reason?: string;
  message?: string;
  currentSnapshot?: SnapshotResult;
}
