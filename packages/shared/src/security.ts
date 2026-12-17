import { BLOCKED_PROTOCOLS, DEFAULT_BLOCKED_DOMAINS } from './constants.js';
import type { DomainRules } from './types.js';

export interface UrlCheckResult {
  allowed: boolean;
  reason?: string;
  sensitive?: boolean;
}

export const DEFAULT_DOMAIN_RULES: DomainRules = {
  protectSensitive: true,
  allowlist: [],
  blocklist: [],
};

/**
 * Match a hostname against a simple wildcard pattern (e.g. "*.example.com", "example.com").
 */
export function matchDomainPattern(hostname: string, pattern: string): boolean {
  const host = hostname.trim().toLowerCase();
  const pat = pattern.trim().toLowerCase();
  if (!host || !pat) return false;
  if (pat === '*') return true;
  if (pat.startsWith('*.')) {
    const suffix = pat.slice(2);
    return host === suffix || host.endsWith('.' + suffix);
  }
  return host === pat;
}

/**
 * Validate whether a URL is allowed to be navigated to or inspected.
 */
export function checkUrlAllowed(
  rawUrl: string,
  rules: Partial<DomainRules> = DEFAULT_DOMAIN_RULES
): UrlCheckResult {
  if (!rawUrl || typeof rawUrl !== 'string') {
    return { allowed: false, reason: 'Empty or invalid URL' };
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { allowed: false, reason: `Malformed URL: ${rawUrl}` };
  }

  const proto = parsed.protocol.toLowerCase();
  if (BLOCKED_PROTOCOLS.includes(proto) || (proto !== 'http:' && proto !== 'https:')) {
    return {
      allowed: false,
      reason: `Blocked protocol "${proto}". Only http:// and https:// URLs are allowed.`,
    };
  }

  const hostname = parsed.hostname.toLowerCase();
  const merged: DomainRules = {
    protectSensitive: rules.protectSensitive ?? true,
    allowlist: rules.allowlist ?? [],
    blocklist: rules.blocklist ?? [],
  };

  // Explicit allowlist overrides sensitive default blocklist when present,
  // unless also explicitly in user blocklist.
  const inUserBlocklist = merged.blocklist.some((p) => matchDomainPattern(hostname, p));
  if (inUserBlocklist) {
    return {
      allowed: false,
      reason: `Domain "${hostname}" is blocked by user blocklist.`,
    };
  }

  const inAllowlist =
    merged.allowlist.length > 0 && merged.allowlist.some((p) => matchDomainPattern(hostname, p));

  if (merged.allowlist.length > 0 && !inAllowlist) {
    return {
      allowed: false,
      reason: `Domain "${hostname}" is not in the configured allowlist.`,
    };
  }

  if (merged.protectSensitive && !inAllowlist) {
    const isSensitive = DEFAULT_BLOCKED_DOMAINS.some((p) => matchDomainPattern(hostname, p));
    if (isSensitive) {
      return {
        allowed: false,
        sensitive: true,
        reason: `Domain "${hostname}" is a protected sensitive site (payment/banking/password manager). Use human takeover or allowlist it explicitly.`,
      };
    }
  }

  return { allowed: true };
}

/**
 * Format a random 6-digit pairing code (e.g. "482913").
 */
export function isValidPairingCode(code: string): boolean {
  return /^\d{6}$/.test(code.replace(/[\s-]/g, ''));
}

export function normalizePairingCode(code: string): string {
  return code.replace(/[\s-]/g, '');
}
