const { evaluateDraftLifecycle, canonicalLifecycle } = require('./draftLifecycle');
const { expirationProtection, canonicalProtection, prepaymentCreationProtection, PREPAYMENT_POLICY } = require('../services/invitationEntitlements');
const { EventError } = require('./eventVersion');

// Trusted creation context only. Callers attach this solely to a fresh insert.
function enrollment(owner, invitationId, now) {
  return {
    lifecycle: { version: 1, enrolledAt: now },
    entitlementProtection: prepaymentCreationProtection({ policy: PREPAYMENT_POLICY,
      isNewInvitation: true, ownerId: String(owner), invitationId: String(invitationId), now }),
  };
}

function permission(raw, now = new Date()) {
  const workingCopy = Object.hasOwn(raw, 'scopeKind');
  try {
    if (Object.hasOwn(raw, 'lifecycle')) canonicalLifecycle(raw.lifecycle, { workingCopy });
    if (Object.hasOwn(raw, 'entitlementProtection')) canonicalProtection(raw.entitlementProtection);
    const protection = expirationProtection(raw, { ownerId: String(raw.owner),
      invitationId: String(workingCopy ? raw.eventId : raw._id) });
    const policy = evaluateDraftLifecycle(raw, { protectionDecision: protection.decision, now });
    if (policy.state === 'unavailable') throw Error();
    return policy;
  } catch {
    throw new EventError('Invitation lifecycle requires review', 503);
  }
}

function assertActive(raw) {
  const policy = permission(raw);
  if (!['active', 'protected', 'exempt-unknown'].includes(policy.state)) {
    throw Object.assign(new EventError('This draft is unavailable for changes until its lifecycle is resolved', 409),
      { code: 'LIFECYCLE_EXPIRED' });
  }
  return policy;
}

function guardActive(raw, filter) {
  const policy = assertActive(raw);
  if (policy.state === 'active') {
    const anchor = Object.hasOwn(raw, 'scopeKind') ? raw.lastMeaningfulActivityAt : raw.lifecycle.lastMeaningfulActivityAt;
    filter.$and.push({ $expr: { $and: [
      { $gte: ['$$NOW', anchor ?? raw.lifecycle.enrolledAt] },
      { $lt: ['$$NOW', policy.expiresAt] },
    ] } });
  }
  return filter;
}

function transfer(raw) {
  permission(raw);
  return {
    ...(Object.hasOwn(raw, 'lifecycle') ? { lifecycle: { ...raw.lifecycle,
      ...(raw.lastMeaningfulActivityAt === null ? {} : { lastMeaningfulActivityAt: raw.lastMeaningfulActivityAt }) } } : {}),
    ...(Object.hasOwn(raw, 'entitlementProtection') ? { entitlementProtection: { ...raw.entitlementProtection } } : {}),
  };
}

module.exports = { enrollment, permission, assertActive, guardActive, transfer };
