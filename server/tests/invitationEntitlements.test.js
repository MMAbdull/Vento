const assert = require('node:assert/strict');
const { test } = require('node:test');
const { ObjectId } = require('mongoose').mongo;
const { PREPAYMENT_POLICY, canonicalProtection, expirationProtection,
  prepaymentCreationProtection } = require('../services/invitationEntitlements');

const owner = new ObjectId('111111111111111111111111');
const invitation = new ObjectId('222222222222222222222222');
const now = new Date('2026-12-13T00:00:00Z');
const subject = { ownerId: String(owner), invitationId: String(invitation) };
const unpaid = () => ({ version: 1, state: 'verified-unpaid', source: PREPAYMENT_POLICY, verifiedAt: new Date(now) });
const paid = () => ({ version: 1, state: 'paid-protected', source: 'stage6-entitlement-v1', verifiedAt: new Date(now) });

test('paid A, unpaid B and unknown C remain invitation-specific under one owner', () => {
  for (const [id, receipt, decision] of [
    ['222222222222222222222222', paid(), 'protected'],
    ['333333333333333333333333', unpaid(), 'verified-unpaid'],
    ['444444444444444444444444', undefined, 'unknown'],
  ]) {
    const record = { _id: new ObjectId(id), owner,
      ...(receipt ? { entitlementProtection: receipt } : {}), role: 'admin', isPaid: true };
    assert.deepEqual(expirationProtection(record, { ownerId: String(owner), invitationId: id }), { decision });
  }
});

test('working copy protection binds the reserved invitation ID, not its opaque copy ID', () => {
  const copy = { _id: 'a'.repeat(64), scopeKind: 'new', owner, eventId: invitation, entitlementProtection: unpaid() };
  assert.equal(expirationProtection(copy, subject).decision, 'verified-unpaid');
  assert.throws(() => expirationProtection(copy, { ...subject, invitationId: copy._id }));
  assert.throws(() => expirationProtection({ ...copy, scopeKind: 'imported' }, subject));
});

test('forged account, Event identity and malformed identity fail before receipt projection', () => {
  const record = { _id: invitation, owner, entitlementProtection: paid() };
  for (const context of [{ ...subject, ownerId: '333333333333333333333333' },
    { ...subject, invitationId: '444444444444444444444444' }, { ...subject, ownerId: { $ne: null } },
    { ...subject, invitationId: 'not-an-id' }]) {
    assert.throws(() => expirationProtection(record, context), TypeError);
  }
  assert.throws(() => expirationProtection({ ...record, owner: null }, subject));
});

test('missing, null, malformed and unsupported provenance never imply unpaid', () => {
  const record = { _id: invitation, owner };
  for (const receipt of [null, undefined, {}, { ...unpaid(), version: 2 }, { ...unpaid(), version: '1' },
    { ...unpaid(), state: 'paid-protected' }, { ...paid(), state: 'verified-unpaid' },
    { ...unpaid(), source: 'customer' }, { ...unpaid(), verifiedAt: now.toISOString() },
    { ...unpaid(), verifiedAt: new Date('invalid') }, { ...unpaid(), ownerId: String(owner) }]) {
    assert.equal(expirationProtection({ ...record, entitlementProtection: receipt }, subject).decision, 'unknown');
    assert.throws(() => canonicalProtection(receipt), TypeError);
  }
  assert.equal(expirationProtection(record, subject).decision, 'unknown');
});

test('canonical receipt ordering and copied dates are deterministic and do not mutate the source', () => {
  const original = unpaid();
  const reordered = { verifiedAt: original.verifiedAt, source: original.source, state: original.state, version: 1 };
  assert.deepEqual(canonicalProtection(reordered), original);
  const canonical = canonicalProtection(original);
  canonical.verifiedAt.setUTCFullYear(2030);
  assert.equal(original.verifiedAt.getTime(), now.getTime());
});

test('only explicit policy plus a genuinely fresh invitation can produce a pre-payment receipt', () => {
  const context = { ...subject, policy: PREPAYMENT_POLICY, isNewInvitation: true, now };
  assert.deepEqual(prepaymentCreationProtection(context), unpaid());
  for (const change of [{ policy: undefined }, { policy: 'unclassified' }, { policy: 'stage6-entitlement-v1' },
    { isNewInvitation: false }, { isNewInvitation: undefined }, { isNewInvitation: 'true' }]) {
    assert.equal(prepaymentCreationProtection({ ...context, ...change }), undefined);
  }
  for (const change of [{ ownerId: '' }, { invitationId: null }, { now: now.toISOString() }, { now: new Date('invalid') }]) {
    assert.throws(() => prepaymentCreationProtection({ ...context, ...change }));
  }
  assert.equal(prepaymentCreationProtection({ ...context, state: 'paid-protected' }).state, 'verified-unpaid');
});

test('projection and receipt factory never mutate records or confer package privileges', () => {
  const record = { _id: invitation, owner, entitlementProtection: paid() };
  const before = JSON.stringify(record);
  const decision = expirationProtection(record, subject);
  assert.deepEqual(Object.keys(decision), ['decision']);
  assert.equal(JSON.stringify(record), before);
  assert.deepEqual(Object.keys(prepaymentCreationProtection({ ...subject, policy: PREPAYMENT_POLICY,
    isNewInvitation: true, now })), ['version', 'state', 'source', 'verifiedAt']);
});
