const { createHash } = require('node:crypto');
const { Long, BSON } = require('mongoose').mongo;

const { FIELDS, publishedContent, publicationInfo } = require('./eventContent');
const { canonicalLifecycle } = require('./draftLifecycle');
const { canonicalProtection } = require('../services/invitationEntitlements');
const OPTIONAL_METADATA = ['lifecycle', 'entitlementProtection'];
const GUARDED = ['owner', ...FIELDS, 'status', 'slug', 'createdAt', 'updatedAt', 'writeRevision', 'contentModelVersion', 'draftSavedAt', 'publishedSnapshot', ...OPTIONAL_METADATA];

class EventError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.statusCode = statusCode;
  }
}

function revision(raw, writable = false) {
  if (!Object.hasOwn(raw, 'writeRevision')) return 'missing';
  const value = raw.writeRevision;
  if (!Long.isLong(value) || value.unsigned || value.isNegative() || (writable && value.equals(Long.MAX_VALUE))) {
    throw new EventError('Invitation version requires review', 503);
  }
  return value.toString();
}

function cell(raw, name) {
  if (!Object.hasOwn(raw, name)) return { present: false, type: 'missing' };
  const value = raw[name];
  if (OPTIONAL_METADATA.includes(name)) {
    try {
      const canonical = name === 'lifecycle' ? canonicalLifecycle(value) : canonicalProtection(value);
      return { present: true, type: 'object', value, encoded: BSON.serialize(canonical).toString('hex') };
    } catch {
      throw new EventError('Invitation metadata requires review', 503);
    }
  }
  if (value === null) return { present: true, type: 'null', value, encoded: null };
  if (typeof value === 'string') return { present: true, type: 'string', value, encoded: value };
  if (value instanceof Date && Number.isFinite(value.getTime())) return { present: true, type: 'date', value, encoded: String(value.getTime()) };
  if (Long.isLong(value)) return { present: true, type: 'long', value, encoded: value.toString() };
  if (value?._bsontype === 'ObjectId') return { present: true, type: 'objectId', value, encoded: value.toHexString() };
  if (typeof value === 'number' && Number.isFinite(value)) {
    const type = Number.isInteger(value) && value >= -2147483648 && value <= 2147483647 ? 'int' : 'double';
    return { present: true, type, value, encoded: value };
  }
  if (typeof value === 'object' && !Array.isArray(value)) {
    return { present: true, type: 'object', value, encoded: BSON.serialize(value).toString('hex') };
  }
  throw new EventError('Invitation data requires review', 503);
}

function contentTag(raw) {
  const version = revision(raw);
  // Absent optional metadata must not alter any pre-M6 tag or durable baseline.
  const tagged = GUARDED.filter(name => !OPTIONAL_METADATA.includes(name) || Object.hasOwn(raw, name));
  const tuple = ['vento-event-v2', String(raw._id), ...tagged.map(name => {
    const item = cell(raw, name);
    return [name, item.type, item.encoded ?? null];
  })];
  const hash = createHash('sha256').update(JSON.stringify(tuple)).digest('hex');
  return `v2:${raw._id}:${version}:${hash}`;
}

function checkTag(raw, expected) {
  if (expected === undefined) throw new EventError('Saved-version precondition required', 428);
  const match = typeof expected === 'string' && /^v[12]:[a-f\d]{24}:(missing|0|[1-9]\d{0,18}):[a-f\d]{64}$/.exec(expected);
  if (!match || (match[1] !== 'missing' && BigInt(match[1]) > 9223372036854775807n)) {
    throw new EventError('Invalid saved-version precondition');
  }
  if (contentTag(raw) !== expected) throw new EventError('Saved invitation changed. Review the server version before continuing.', 409);
}

function conditionalFilter(raw, owner) {
  revision(raw, true);
  return {
    _id: raw._id,
    owner,
    $and: GUARDED.map(name => {
      const item = cell(raw, name);
      if (!item.present) return { [name]: { $exists: false } };
      return { $expr: { $and: [
        { $eq: [{ $type: `$${name}` }, item.type] },
        { $eq: [`$${name}`, { $literal: item.value }] },
      ] } };
    }),
  };
}

function eventDTO(raw, privateResponse = true) {
  if (!privateResponse) {
    if (raw.status !== 'published') throw new EventError('Event not found', 404);
    let fields;
    try { fields = publishedContent(raw); } catch { throw new EventError('Published invitation requires review', 503); }
    if (!fields) throw new EventError('Event not found', 404);
    const output = { _id: String(raw._id), slug: raw.slug, status: raw.status };
    for (const [key, value] of Object.entries(fields)) {
      if (value !== null && !(value instanceof Date) && typeof value !== 'string') {
        throw new EventError('Invitation data requires review', 503);
      }
      output[key] = value instanceof Date ? value.toISOString() : value;
    }
    return output;
  }
  let publication;
  try { publication = publicationInfo(raw); } catch { throw new EventError('Published invitation requires review', 503); }
  const output = { _id: String(raw._id), publication };
  for (const name of [...FIELDS, 'status', 'slug', 'createdAt', 'updatedAt', 'draftSavedAt']) {
    if (!Object.hasOwn(raw, name)) continue;
    const value = raw[name];
    if (value !== null && !(value instanceof Date) && typeof value !== 'string') throw new EventError('Invitation data requires review', 503);
    output[name] = value instanceof Date ? value.toISOString() : value;
  }
  if (!Object.hasOwn(raw, 'language')) output.language = 'en';
  if (!Object.hasOwn(raw, 'theme')) output.theme = 'classic-rose';
  output.owner = String(raw.owner);
  output.contentTag = contentTag(raw);
  output.writeRevision = revision(raw) === 'missing' ? null : revision(raw);
  return output;
}

module.exports = { FIELDS, GUARDED, EventError, revision, cell, contentTag, checkTag, conditionalFilter, eventDTO };
