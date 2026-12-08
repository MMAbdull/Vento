const { createHash } = require('node:crypto');
const { FIELDS } = require('./eventContent');
const { exactKeys, validateManualFields } = require('./draftRecoveryValidation');

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const hash = /^[a-f0-9]{64}$/;
const timestamp = value => value instanceof Date && Number.isFinite(value.getTime());

function identity(recordId, requestId, reservationTag) {
  return digest(['vento-save-intent-v1', recordId, requestId, reservationTag]);
}

function contentHash(fields) {
  return digest(FIELDS.map(name => [name, fields[name]]));
}

function eventFields(event) {
  return Object.fromEntries(FIELDS.map(name => [name,
    name === 'date' ? new Date(event.date).toISOString().slice(0, 10) : event[name] ?? '']));
}

function complete(fields) {
  validateManualFields(fields, true);
}

function eventTag(tag, eventId) {
  const match = typeof tag === 'string' && /^v2:([a-f0-9]{24}):(missing|0|[1-9]\d{0,18}):[a-f0-9]{64}$/.exec(tag);
  return match && match[1] === String(eventId)
    && (match[2] === 'missing' || BigInt(match[2]) <= 9223372036854775807n) ? match[2] : null;
}

function reservationTag(tag, id) {
  const match = typeof tag === 'string' && /^dr1:([a-f0-9]{64}):(0|[1-9]\d{0,18}):[a-f0-9]{64}$/.exec(tag);
  return Boolean(match && match[1] === id && BigInt(match[2]) <= 9223372036854775807n);
}

function assertState(raw) {
  const intent = raw.saveIntent;
  if (intent !== null) {
    if (!exactKeys(intent, ['id', 'requestId', 'reservationTag', 'kind', 'eventId', 'expectedEventTag',
      'expectedRevision', 'baseline', 'fields', 'contentHash', 'state', 'createdAt', 'attemptedAt'])
        || !uuid.test(intent.requestId) || !reservationTag(intent.reservationTag, raw._id)
        || intent.id !== identity(raw._id, intent.requestId, intent.reservationTag)
        || intent.eventId?._bsontype !== 'ObjectId' || !intent.eventId.equals(raw.eventId)
        || !['create', 'update'].includes(intent.kind) || !['reserved', 'attempted'].includes(intent.state)
        || !timestamp(intent.createdAt)
        || (intent.state === 'reserved' ? intent.attemptedAt !== null : !timestamp(intent.attemptedAt))) throw Error('Invalid intent');
    complete(intent.fields);
    if (intent.contentHash !== contentHash(intent.fields)) throw Error('Invalid payload binding');
    if (JSON.stringify(intent.baseline) !== JSON.stringify(raw.manualBaseline)) throw Error('Changed intent baseline');
    if (intent.kind === 'create') {
      if (raw.scopeKind !== 'new' || intent.baseline !== null || intent.expectedEventTag !== null
          || intent.expectedRevision !== null) throw Error('Invalid create intent');
    } else if (!intent.baseline || intent.expectedEventTag !== intent.baseline.contentTag
        || eventTag(intent.expectedEventTag, raw.eventId) !== intent.expectedRevision) throw Error('Invalid update intent');
  }
  const receipt = raw.lastSave;
  if (receipt !== undefined) {
    if (!exactKeys(receipt, ['id', 'requestId', 'reservationTag', 'eventId', 'contentHash', 'expectedEventTag',
      'outcome', 'eventTag', 'acknowledgedAt']) || !uuid.test(receipt.requestId)
        || !reservationTag(receipt.reservationTag, raw._id)
        || receipt.id !== identity(raw._id, receipt.requestId, receipt.reservationTag)
        || receipt.eventId?._bsontype !== 'ObjectId' || !receipt.eventId.equals(raw.eventId)
        || !hash.test(receipt.contentHash) || !['saved', 'superseded'].includes(receipt.outcome)
        || !eventTag(receipt.eventTag, raw.eventId) || !timestamp(receipt.acknowledgedAt)
        || (receipt.expectedEventTag !== null && !eventTag(receipt.expectedEventTag, raw.eventId))) throw Error('Invalid Save receipt');
  }
}

function intentDTO(intent) {
  return intent === null ? null : { ...intent, eventId: String(intent.eventId),
    createdAt: intent.createdAt.toISOString(), attemptedAt: intent.attemptedAt?.toISOString() ?? null };
}

function receiptDTO(receipt) {
  return receipt === undefined ? undefined : { ...receipt, eventId: String(receipt.eventId),
    acknowledgedAt: receipt.acknowledgedAt.toISOString() };
}

module.exports = { uuid, hash, identity, contentHash, eventFields, complete, eventTag, assertState, intentDTO, receiptDTO };
