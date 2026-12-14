const { createHash } = require('node:crypto');
const { BSON, Long } = require('mongoose').mongo;
const { EventError } = require('./eventVersion');
const { FIELDS } = require('./eventContent');
const { exactKeys, validateFields, validateManualFields } = require('./draftRecoveryValidation');
const saveIntent = require('./draftSaveIntent');
const { canonicalLifecycle } = require('./draftLifecycle');
const { canonicalProtection } = require('../services/invitationEntitlements');

const OPTIONAL_METADATA = ['lifecycle', 'entitlementProtection'];
const GUARDED = ['owner', 'scopeKey', 'scopeKind', 'eventId', 'schemaVersion', 'fields',
  'manualBaseline', 'writeRevision', 'createdAt', 'updatedAt', 'lastMeaningfulActivityAt', 'saveIntent', 'lastSave', ...OPTIONAL_METADATA];
const idPattern = /^[a-f0-9]{64}$/;
const objectId = value => value?._bsontype === 'ObjectId';
const validTimestamp = value => value instanceof Date && Number.isFinite(value.getTime());

function identity(owner, scopeKey) {
  return createHash('sha256').update(`vento-working-copy-v1:${owner}:${scopeKey}`).digest('hex');
}

function revision(raw, writable = false, fencing = false) {
  const value = raw.writeRevision;
  if (!Long.isLong(value) || value.unsigned || value.isNegative()
      || (writable && value.equals(Long.MAX_VALUE))
      || (fencing && value.greaterThanOrEqual(Long.MAX_VALUE.subtract(Long.ONE)))) {
    throw new EventError('Working-copy revision requires review', 503);
  }
  return value.toString();
}

function assertRecord(raw) {
  try {
    if (!exactKeys(raw, ['_id', ...GUARDED], ['_id', ...GUARDED.filter(name => name !== 'lastSave' && !OPTIONAL_METADATA.includes(name))]) || !idPattern.test(raw._id) || !objectId(raw.owner)
        || !objectId(raw.eventId) || raw.schemaVersion !== 1
        || !['new', 'existing'].includes(raw.scopeKind) || typeof raw.scopeKey !== 'string'
        || identity(String(raw.owner), raw.scopeKey) !== raw._id
        || !validTimestamp(raw.createdAt) || !validTimestamp(raw.updatedAt)
        || (raw.lastMeaningfulActivityAt !== null && (!validTimestamp(raw.lastMeaningfulActivityAt)
          || raw.lastMeaningfulActivityAt < raw.createdAt))) throw Error();
    const expectedScope = raw.scopeKind === 'existing' ? `event:${raw.eventId}` : null;
    if (expectedScope ? raw.scopeKey !== expectedScope
      : !/^new:[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(raw.scopeKey)) throw Error();
    try { validateFields(raw.fields); } catch {
      // Initialization may carry complete legacy Event content. Autosave PUT still
      // enforces its separate limits; later acknowledgement must not rewrite progress.
      validateManualFields(raw.fields, true);
    }
    if (Object.hasOwn(raw, 'lifecycle')) canonicalLifecycle(raw.lifecycle, { workingCopy: true });
    if (Object.hasOwn(raw, 'entitlementProtection')) canonicalProtection(raw.entitlementProtection);
    revision(raw);
    if (raw.manualBaseline === null) {
      if (raw.scopeKind !== 'new' || raw.lastSave !== undefined) throw Error();
    } else {
      const baseline = raw.manualBaseline;
      if (!exactKeys(baseline, ['contentTag', 'fields']) || !exactKeys(baseline.fields, FIELDS)
          || !new RegExp(`^v2:${raw.eventId}:(missing|0|[1-9]\\d{0,18}):[a-f0-9]{64}$`).test(baseline.contentTag)) throw Error();
      const baselineRevision = baseline.contentTag.split(':')[2];
      if (baselineRevision !== 'missing' && BigInt(baselineRevision) > 9223372036854775807n) throw Error();
      validateManualFields(baseline.fields, true);
    }
    saveIntent.assertState(raw);
  } catch {
    throw new EventError('Stored working copy requires review', 503);
  }
}

function contentTag(raw) {
  assertRecord(raw);
  const values = ['_id', ...GUARDED].filter(key => Object.hasOwn(raw, key)).map(key => {
    const value = key === 'lifecycle' ? canonicalLifecycle(raw[key], { workingCopy: true })
      : key === 'entitlementProtection' ? canonicalProtection(raw[key]) : raw[key];
    return [key, value];
  });
  const bytes = BSON.serialize(Object.fromEntries(values));
  return `dr1:${raw._id}:${revision(raw)}:${createHash('sha256').update(bytes).digest('hex')}`;
}

function checkTag(raw, expected) {
  if (expected === undefined) throw new EventError('Working-copy precondition required', 428);
  const match = typeof expected === 'string' && /^dr1:[a-f0-9]{64}:(0|[1-9]\d{0,18}):[a-f0-9]{64}$/.exec(expected);
  if (!match || BigInt(match[1]) > 9223372036854775807n) throw new EventError('Invalid working-copy precondition');
  if (contentTag(raw) !== expected) throw new EventError('Working copy changed; review the current version', 409);
}

function conditionalFilter(raw, owner) {
  assertRecord(raw);
  revision(raw, true);
  return { _id: raw._id, owner, $and: GUARDED.map(name => {
    if (!Object.hasOwn(raw, name)) return { [name]: { $exists: false } };
    const value = raw[name];
    const type = value === null ? 'null' : Long.isLong(value) ? 'long' : objectId(value) ? 'objectId'
      : value instanceof Date ? 'date' : typeof value === 'number' ? 'int' : typeof value;
    return { $expr: { $and: [
      { $eq: [{ $type: `$${name}` }, type] },
      { $eq: [`$${name}`, { $literal: value }] },
    ] } };
  }) };
}

function dto(raw) {
  const tag = contentTag(raw);
  return { id: raw._id, ownerId: String(raw.owner), scopeKind: raw.scopeKind, eventId: String(raw.eventId), schemaVersion: 1,
    fields: { ...raw.fields }, manualBaseline: raw.manualBaseline === null ? null : {
      contentTag: raw.manualBaseline.contentTag, fields: { ...raw.manualBaseline.fields },
    }, writeRevision: revision(raw), contentTag: tag,
    createdAt: raw.createdAt.toISOString(), updatedAt: raw.updatedAt.toISOString(),
    lastMeaningfulActivityAt: raw.lastMeaningfulActivityAt?.toISOString() ?? null, saveIntent: saveIntent.intentDTO(raw.saveIntent),
    ...(raw.lastSave === undefined ? {} : { lastSave: saveIntent.receiptDTO(raw.lastSave) }) };
}

module.exports = { GUARDED, idPattern, identity, revision, assertRecord, contentTag, checkTag, conditionalFilter, dto };
