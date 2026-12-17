import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DATA_DIR_NAME,
  DEFAULT_DOMAIN_RULES,
  type BrowserKind,
  type DomainRules,
} from '@nya/shared';

export interface StoredProfile {
  profileId: string;
  alias: string;
  tokenHash: string;
  browser: BrowserKind;
  pairedAt: string;
  lastSeenAt: string;
}

export interface HubPersistedState {
  version: number;
  defaultProfileId?: string;
  domainRules: DomainRules;
  profiles: Record<string, StoredProfile>;
}

const DEFAULT_STATE: HubPersistedState = {
  version: 1,
  domainRules: { ...DEFAULT_DOMAIN_RULES },
  profiles: {},
};

export function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export function timingSafeEqualStr(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function generateSecret(bytes = 32): string {
  return crypto.randomBytes(bytes).toString('hex');
}

export function generatePairingCode(): string {
  const num = crypto.randomInt(0, 1_000_000);
  return num.toString().padStart(6, '0');
}

export function getDefaultDataDir(): string {
  if (process.env.NYA_BRIDGE_DATA_DIR) {
    return path.resolve(process.env.NYA_BRIDGE_DATA_DIR);
  }
  return path.join(os.homedir(), '.gemini', DATA_DIR_NAME);
}

export class HubStore {
  readonly dataDir: string;
  private readonly secretPath: string;
  private readonly statePath: string;
  private hubSecret: string;
  private state: HubPersistedState;

  constructor(dataDir: string = getDefaultDataDir()) {
    this.dataDir = dataDir;
    this.secretPath = path.join(dataDir, 'hub-secret');
    this.statePath = path.join(dataDir, 'state.json');
    this.ensureDir();
    this.hubSecret = this.loadOrCreateSecret();
    this.state = this.loadState();
  }

  private ensureDir(): void {
    fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(this.dataDir, 0o700);
    } catch {
      // Ignore chmod failures on unsupported filesystems (e.g. Windows).
    }
  }

  private loadOrCreateSecret(): string {
    try {
      const existing = fs.readFileSync(this.secretPath, 'utf8').trim();
      if (existing.length >= 32) {
        return existing;
      }
    } catch {
      // Will create below.
    }
    const secret = generateSecret(32);
    this.atomicWrite(this.secretPath, secret + '\n');
    return secret;
  }

  private loadState(): HubPersistedState {
    try {
      const raw = fs.readFileSync(this.statePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<HubPersistedState>;
      return {
        version: 1,
        defaultProfileId: parsed.defaultProfileId,
        domainRules: {
          protectSensitive: parsed.domainRules?.protectSensitive ?? true,
          allowlist: Array.isArray(parsed.domainRules?.allowlist)
            ? parsed.domainRules.allowlist
            : [],
          blocklist: Array.isArray(parsed.domainRules?.blocklist)
            ? parsed.domainRules.blocklist
            : [],
        },
        profiles: parsed.profiles && typeof parsed.profiles === 'object' ? parsed.profiles : {},
      };
    } catch {
      const initial: HubPersistedState = {
        version: 1,
        domainRules: { ...DEFAULT_DOMAIN_RULES },
        profiles: {},
      };
      this.saveState(initial);
      return initial;
    }
  }

  private atomicWrite(filePath: string, content: string): void {
    const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, content, { mode: 0o600, encoding: 'utf8' });
    fs.renameSync(tmp, filePath);
    try {
      fs.chmodSync(filePath, 0o600);
    } catch {
      // Ignore on unsupported filesystems.
    }
  }

  private saveState(state: HubPersistedState = this.state): void {
    this.atomicWrite(this.statePath, JSON.stringify(state, null, 2) + '\n');
  }

  getHubSecret(): string {
    return this.hubSecret;
  }

  verifyHubSecret(candidate: string): boolean {
    if (!candidate || typeof candidate !== 'string') return false;
    return timingSafeEqualStr(candidate, this.hubSecret);
  }

  getDomainRules(): DomainRules {
    return {
      protectSensitive: this.state.domainRules.protectSensitive,
      allowlist: [...this.state.domainRules.allowlist],
      blocklist: [...this.state.domainRules.blocklist],
    };
  }

  setDomainRules(rules: Partial<DomainRules>): DomainRules {
    this.state.domainRules = {
      protectSensitive: rules.protectSensitive ?? this.state.domainRules.protectSensitive,
      allowlist: rules.allowlist ?? this.state.domainRules.allowlist,
      blocklist: rules.blocklist ?? this.state.domainRules.blocklist,
    };
    this.saveState();
    return this.getDomainRules();
  }

  getDefaultProfileId(): string | undefined {
    return this.state.defaultProfileId;
  }

  setDefaultProfileId(profileId: string | undefined): void {
    if (profileId && !this.state.profiles[profileId]) {
      throw new Error(`Profile "${profileId}" is not paired.`);
    }
    this.state.defaultProfileId = profileId;
    this.saveState();
  }

  getProfile(profileId: string): StoredProfile | undefined {
    return this.state.profiles[profileId];
  }

  listProfiles(): StoredProfile[] {
    return Object.values(this.state.profiles);
  }

  findProfileByQuery(query: string): StoredProfile | undefined {
    const q = query.trim();
    if (!q) return undefined;
    if (this.state.profiles[q]) return this.state.profiles[q];
    const lower = q.toLowerCase();
    return Object.values(this.state.profiles).find((p) => p.alias.toLowerCase() === lower);
  }

  verifyProfileToken(profileId: string, token: string | undefined): boolean {
    if (!token) return false;
    const stored = this.state.profiles[profileId];
    if (!stored) return false;
    return timingSafeEqualStr(hashToken(token), stored.tokenHash);
  }

  savePairedProfile(params: {
    profileId: string;
    alias: string;
    browser: BrowserKind;
    token: string;
  }): StoredProfile {
    const now = new Date().toISOString();
    const existing = this.state.profiles[params.profileId];
    const record: StoredProfile = {
      profileId: params.profileId,
      alias: params.alias.trim() || this.nextDefaultAlias(params.browser),
      tokenHash: hashToken(params.token),
      browser: params.browser,
      pairedAt: existing?.pairedAt ?? now,
      lastSeenAt: now,
    };
    this.state.profiles[params.profileId] = record;
    if (!this.state.defaultProfileId) {
      this.state.defaultProfileId = record.profileId;
    }
    this.saveState();
    return record;
  }

  updateProfileMeta(
    profileId: string,
    patch: Partial<Pick<StoredProfile, 'alias' | 'browser' | 'lastSeenAt'>>
  ): StoredProfile | undefined {
    const existing = this.state.profiles[profileId];
    if (!existing) return undefined;
    if (patch.alias !== undefined && patch.alias.trim()) {
      existing.alias = patch.alias.trim();
    }
    if (patch.browser !== undefined) {
      existing.browser = patch.browser;
    }
    if (patch.lastSeenAt !== undefined) {
      existing.lastSeenAt = patch.lastSeenAt;
    }
    this.saveState();
    return existing;
  }

  revokeProfile(profileId: string): boolean {
    if (!this.state.profiles[profileId]) return false;
    delete this.state.profiles[profileId];
    if (this.state.defaultProfileId === profileId) {
      const remaining = Object.keys(this.state.profiles);
      this.state.defaultProfileId = remaining[0];
    }
    this.saveState();
    return true;
  }

  nextDefaultAlias(browser: BrowserKind = 'chrome'): string {
    const prefix =
      browser === 'edge'
        ? 'Edge'
        : browser === 'brave'
          ? 'Brave'
          : browser === 'arc'
            ? 'Arc'
            : 'Chrome';
    const used = new Set(Object.values(this.state.profiles).map((p) => p.alias.toLowerCase()));
    for (let i = 1; i < 1000; i++) {
      const candidate = `${prefix}-${i}`;
      if (!used.has(candidate.toLowerCase())) return candidate;
    }
    return `${prefix}-${Date.now()}`;
  }
}

export { DEFAULT_STATE };
