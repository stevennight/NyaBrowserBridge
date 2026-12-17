import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  checkUrlAllowed,
  isValidPairingCode,
  matchDomainPattern,
  normalizePairingCode,
} from './security.js';

describe('matchDomainPattern', () => {
  it('matches exact and wildcard subdomains', () => {
    assert.equal(matchDomainPattern('example.com', 'example.com'), true);
    assert.equal(matchDomainPattern('sub.example.com', '*.example.com'), true);
    assert.equal(matchDomainPattern('example.com', '*.example.com'), true);
    assert.equal(matchDomainPattern('notexample.com', '*.example.com'), false);
    assert.equal(matchDomainPattern('a.b.example.com', '*.example.com'), true);
  });
});

describe('checkUrlAllowed', () => {
  it('blocks dangerous protocols unconditionally', () => {
    for (const url of [
      'chrome://extensions',
      'chrome-extension://abcdef/popup.html',
      'edge://settings',
      'file:///etc/passwd',
      'javascript:alert(1)',
      'data:text/html,<h1>hi</h1>',
    ]) {
      const res = checkUrlAllowed(url, { protectSensitive: false });
      assert.equal(res.allowed, false, `Expected ${url} to be blocked`);
    }
  });

  it('allows normal http and https URLs by default', () => {
    assert.equal(checkUrlAllowed('http://localhost:3000/orders').allowed, true);
    assert.equal(checkUrlAllowed('https://app.example.com/dashboard').allowed, true);
  });

  it('blocks sensitive payment/password domains when protectSensitive is true', () => {
    const res = checkUrlAllowed('https://checkout.stripe.com/pay/cs_123');
    assert.equal(res.allowed, false);
    assert.equal(res.sensitive, true);

    const allowedWhenOff = checkUrlAllowed('https://checkout.stripe.com/pay/cs_123', {
      protectSensitive: false,
    });
    assert.equal(allowedWhenOff.allowed, true);
  });

  it('respects allowlist and blocklist precedence', () => {
    // Allowlist restricts other domains
    assert.equal(
      checkUrlAllowed('https://other.com', { allowlist: ['*.example.com'] }).allowed,
      false
    );
    assert.equal(
      checkUrlAllowed('https://app.example.com', { allowlist: ['*.example.com'] }).allowed,
      true
    );
    // Explicit allowlist overrides default sensitive list
    assert.equal(
      checkUrlAllowed('https://checkout.stripe.com', {
        protectSensitive: true,
        allowlist: ['checkout.stripe.com'],
      }).allowed,
      true
    );
    // User blocklist always wins over allowlist
    assert.equal(
      checkUrlAllowed('https://secret.example.com', {
        allowlist: ['*.example.com'],
        blocklist: ['secret.example.com'],
      }).allowed,
      false
    );
  });
});

describe('pairing code helpers', () => {
  it('validates and normalizes 6-digit codes', () => {
    assert.equal(isValidPairingCode('482913'), true);
    assert.equal(isValidPairingCode('482-913'), true);
    assert.equal(isValidPairingCode('482 913'), true);
    assert.equal(isValidPairingCode('12345'), false);
    assert.equal(isValidPairingCode('abcdef'), false);
    assert.equal(normalizePairingCode('482-913'), '482913');
  });
});
