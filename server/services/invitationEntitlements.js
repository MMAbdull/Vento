const OBJECT_ID = /^[a-f0-9]{24}$/;
const PREPAYMENT_POLICY = 'prepayment-creation-v1';
const STAGE6_SOURCE = 'stage6-entitlement-v1';

function objectId(value) {
  const text = value?._bsontype === 'ObjectId' ? value.toHexString() : value;
  if (typeof text !== 'string' || !OBJECT_ID.test(text)) {
    throw new TypeError('Invalid invitation protection identity');
  }
  return text;
}

function canonicalProtection(value) {
  const keys = ['version', 'state', 'source', 'verifiedAt'];
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).length !== keys.length || !keys.every(key => Object.hasOwn(value, key))
      || value.version !== 1 || !(value.verifiedAt instanceof Date)
      || !Number.isFinite(value.verifiedAt.getTime())) {
    throw new TypeError('Invalid invitation protection receipt');
  }
  const unpaid = value.source === PREPAYMENT_POLICY && value.state === 'verified-unpaid';
  const paid = value.source === STAGE6_SOURCE && value.state === 'paid-protected';
  if (!unpaid && !paid) throw new TypeError('Unsupported invitation protection provenance');
  return { version: 1, state: value.state, source: value.source, verifiedAt: new Date(value.verifiedAt) };
}

// Trusted server-record projection, not verification of a client claim or a purchase.
function expirationProtection(record, { ownerId, invitationId }) {
  const owner = objectId(ownerId);
  const invitation = objectId(invitationId);
  const workingCopy = Object.hasOwn(record, 'scopeKind');
  if (workingCopy && !['new', 'existing'].includes(record.scopeKind)) {
    throw new TypeError('Invalid invitation protection authority');
  }
  if (objectId(record.owner) !== owner
      || objectId(workingCopy ? record.eventId : record._id) !== invitation) {
    throw new TypeError('Invitation protection authority mismatch');
  }
  if (!Object.hasOwn(record, 'entitlementProtection')) return { decision: 'unknown' };
  try {
    const receipt = canonicalProtection(record.entitlementProtection);
    return { decision: receipt.state === 'paid-protected' ? 'protected' : 'verified-unpaid' };
  } catch {
    return { decision: 'unknown' };
  }
}

// Pure factory for future insert-only integration. No production caller in M6-02.
// Context must come from the trusted creation path, never a customer request body.
function prepaymentCreationProtection({ policy, isNewInvitation, ownerId, invitationId, now }) {
  objectId(ownerId);
  objectId(invitationId);
  if (policy !== PREPAYMENT_POLICY || isNewInvitation !== true) return undefined;
  return canonicalProtection({ version: 1, state: 'verified-unpaid', source: PREPAYMENT_POLICY, verifiedAt: now });
}

module.exports = { PREPAYMENT_POLICY, canonicalProtection, expirationProtection, prepaymentCreationProtection };
