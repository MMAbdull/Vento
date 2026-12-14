import { describe, expect, it } from 'vitest';
import { verifyLifecycle } from './lifecycleApi';

const id = '1'.repeat(24);
const base = { state: 'expired-recoverable', authority: 'event', authorityId: id,
  authorityContentTag: `v2:${id}:3:${'a'.repeat(64)}`, canRecover: true,
  expiresAt: '2026-12-12T00:00:00Z', recoveryUntil: '2026-12-19T00:00:00Z', serverNow: '2026-12-13T00:00:00Z' };

describe('private lifecycle proof validation', () => {
  it('accepts a bound proof and a bounded list summary without a write proof', () => {
    expect(verifyLifecycle(base, { eventId: id })).toEqual(base);
    const { authorityContentTag, ...summary } = base;
    void authorityContentTag;
    expect(verifyLifecycle(summary, { eventId: id, summary: true })).toEqual(summary);
    expect(verifyLifecycle(undefined)).toBeNull();
  });
  it.each([{ authorityId: '2'.repeat(24) }, { canRecover: false }, { expiresAt: 'invalid' },
    { recoveryUntil: '2026-12-20T00:00:00Z' }, { authorityContentTag: `v2:${id}:9223372036854775808:${'a'.repeat(64)}` },
    { state: 'paid-by-client' }])('rejects malformed, foreign or inconsistent status: %j', change => {
    expect(() => verifyLifecycle({ ...base, ...change }, { eventId: id })).toThrow();
  });
  it('keeps exhausted Int64 proofs readable but unavailable for another write', () => {
    const result = verifyLifecycle({ ...base, authorityContentTag: `v2:${id}:9223372036854775807:${'a'.repeat(64)}` });
    expect(result.unwritable).toBe(true);
  });
});
