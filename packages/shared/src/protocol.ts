import type {
  BatchAction,
  BatchResult,
  BrowserKind,
  ConsoleEntry,
  DiagnosticsResult,
  DomainRules,
  EvalResult,
  NetworkErrorEntry,
  ProfileInfo,
  ScreenshotResult,
  SnapshotResult,
  TabInfo,
  TakeoverResult,
} from './types.js';

// ---------------------------------------------------------------------------
// Extension <-> Hub WebSocket Messages
// ---------------------------------------------------------------------------

export interface ExtHelloMsg {
  type: 'ext:hello';
  protocolVersion: number;
  profileId: string;
  alias: string;
  browser: BrowserKind;
  extensionVersion: string;
  token?: string;
}

export interface ExtPongMsg {
  type: 'ext:pong';
  ts: number;
}

export interface ExtRpcResponseMsg {
  type: 'ext:rpc_response';
  id: string;
  ok: boolean;
  result?: unknown;
  error?: string;
}

export interface ExtStateUpdateMsg {
  type: 'ext:state_update';
  alias?: string;
  paused?: boolean;
  activeTabCount?: number;
  controlledTabIds?: number[];
  domainRules?: DomainRules;
}

export interface ExtTakeoverResolvedMsg {
  type: 'ext:takeover_resolved';
  takeoverId: string;
  tabId: number;
  resumed: boolean;
  cancelled?: boolean;
}

export interface ExtDiagnosticsEventMsg {
  type: 'ext:diagnostics';
  tabId: number;
  console?: ConsoleEntry;
  networkError?: NetworkErrorEntry;
}

export interface ExtRequestPairingMsg {
  type: 'ext:request_pairing';
}

export type ExtToHubMessage =
  | ExtHelloMsg
  | ExtPongMsg
  | ExtRpcResponseMsg
  | ExtStateUpdateMsg
  | ExtTakeoverResolvedMsg
  | ExtDiagnosticsEventMsg
  | ExtRequestPairingMsg;

export interface HubWelcomeMsg {
  type: 'hub:welcome';
  status: 'authenticated' | 'pending';
  profileId: string;
  alias: string;
  isDefault: boolean;
  pairingCode?: string;
  pairingExpiresAt?: number;
  hubVersion: string;
  domainRules?: DomainRules;
}

export interface HubPairedMsg {
  type: 'hub:paired';
  token: string;
  alias: string;
  isDefault: boolean;
}

export interface HubPingMsg {
  type: 'hub:ping';
  ts: number;
}

export type ExtRpcMethod =
  | 'tabs.list'
  | 'tabs.create'
  | 'tabs.activate'
  | 'tabs.close'
  | 'tabs.detach'
  | 'snapshot'
  | 'batch'
  | 'screenshot'
  | 'eval'
  | 'diagnostics'
  | 'upload'
  | 'takeover.start'
  | 'takeover.stop'
  | 'status.show'
  | 'status.hide'
  | 'config.update';

export interface HubRpcRequestMsg {
  type: 'hub:rpc_request';
  id: string;
  method: ExtRpcMethod;
  params: Record<string, unknown>;
}

export interface HubErrorMsg {
  type: 'hub:error';
  code: string;
  message: string;
}

export interface HubRevokedMsg {
  type: 'hub:revoked';
  reason: string;
}

export type HubToExtMessage =
  | HubWelcomeMsg
  | HubPairedMsg
  | HubPingMsg
  | HubRpcRequestMsg
  | HubErrorMsg
  | HubRevokedMsg;

// ---------------------------------------------------------------------------
// MCP Shim <-> Hub WebSocket Messages
// ---------------------------------------------------------------------------

export interface ShimAuthMsg {
  type: 'shim:auth';
  protocolVersion: number;
  secret: string;
  clientId: string;
}

export interface ShimRpcRequestMsg {
  type: 'shim:rpc_request';
  id: string;
  method: HubToolMethod;
  params: Record<string, unknown>;
}

export interface ShimPongMsg {
  type: 'shim:pong';
  ts: number;
}

export type ShimToHubMessage = ShimAuthMsg | ShimRpcRequestMsg | ShimPongMsg;

export interface HubShimAuthOkMsg {
  type: 'hub:auth_ok';
  hubVersion: string;
  pid: number;
}

export interface HubShimRpcResponseMsg {
  type: 'hub:rpc_response';
  id: string;
  ok: boolean;
  result?: unknown;
  error?: string;
}

export interface HubShimPingMsg {
  type: 'hub:ping';
  ts: number;
}

export type HubToShimMessage = HubShimAuthOkMsg | HubShimRpcResponseMsg | HubShimPingMsg | HubErrorMsg;

// ---------------------------------------------------------------------------
// Hub Tool Methods (shared by MCP Shim & Hub)
// ---------------------------------------------------------------------------

export type HubToolMethod =
  | 'nya_profiles'
  | 'nya_pair'
  | 'nya_tabs'
  | 'nya_snapshot'
  | 'nya_batch'
  | 'nya_screenshot'
  | 'nya_eval'
  | 'nya_diagnostics'
  | 'nya_upload'
  | 'nya_takeover';

export interface NyaProfilesParams {
  action?: 'list' | 'set_default' | 'rename' | 'revoke';
  profile?: string;
  alias?: string;
  includeOffline?: boolean;
}

export interface NyaProfilesResult {
  profiles: ProfileInfo[];
  defaultProfileId?: string;
  hubPort: number;
}

export interface NyaPairParams {
  code?: string;
  profileId?: string;
  alias?: string;
}

export interface NyaPairResult {
  ok: boolean;
  profile?: ProfileInfo;
  pending?: ProfileInfo[];
  message: string;
}

export interface NyaTabsParams {
  action?: 'list' | 'create' | 'activate' | 'close' | 'detach';
  profile?: string;
  tabId?: number;
  url?: string;
  active?: boolean;
}

export interface NyaTabsResult {
  tabs?: TabInfo[];
  tab?: TabInfo;
  closed?: boolean;
  detached?: boolean;
}

export interface NyaSnapshotParams {
  profile?: string;
  tabId?: number;
  scopeSelector?: string;
  maxElements?: number;
  includeAllFrames?: boolean;
}

export interface NyaBatchParams {
  profile?: string;
  tabId?: number;
  snapshotId?: string;
  actions: BatchAction[];
  returnSnapshot?: boolean;
  scopeSelector?: string;
}

export interface NyaScreenshotParams {
  profile?: string;
  tabId?: number;
  selector?: string;
  ref?: number;
  fullPage?: boolean;
  format?: 'png' | 'jpeg';
  quality?: number;
}

export interface NyaEvalParams {
  profile?: string;
  tabId?: number;
  expression: string;
  awaitPromise?: boolean;
  useCdp?: boolean;
}

export interface NyaDiagnosticsParams {
  profile?: string;
  tabId?: number;
  attachCdp?: boolean;
  clear?: boolean;
  levels?: Array<'log' | 'info' | 'warn' | 'error' | 'debug'>;
  /** Also return successful (2xx/3xx) requests, not just errors (default false) */
  includeAllRequests?: boolean;
  /** Case-insensitive substring filter on request URL */
  urlFilter?: string;
  /** Filter requests by CDP resourceType (e.g. ["XHR", "Fetch"]) */
  resourceTypes?: string[];
  /** Fetch full headers + request/response body for a single requestId (on-demand) */
  requestId?: string;
  /** Include cached request/response bodies inline in the list (default false) */
  includeBodies?: boolean;
  /** Max characters returned for request/response bodies (default 8000, max 32000) */
  maxBodyChars?: number;
  /** Max console/network items returned (default 50, most recent) */
  limit?: number;
}

export interface NyaUploadParams {
  profile?: string;
  tabId?: number;
  selector?: string;
  ref?: number;
  files: string[];
}

export interface NyaTakeoverParams {
  profile?: string;
  tabId?: number;
  reason: string;
  instructions?: string;
  timeoutMs?: number;
  returnSnapshot?: boolean;
}

export interface HubToolResultMap {
  nya_profiles: NyaProfilesResult;
  nya_pair: NyaPairResult;
  nya_tabs: NyaTabsResult;
  nya_snapshot: SnapshotResult;
  nya_batch: BatchResult;
  nya_screenshot: ScreenshotResult;
  nya_eval: EvalResult;
  nya_diagnostics: DiagnosticsResult;
  nya_upload: { ok: boolean; fileCount: number; message?: string };
  nya_takeover: TakeoverResult;
}
