const Event = require('../models/Event');
const { ObjectId, Long } = require('mongoose').mongo;
const { FIELDS, conditionalFilter, EventError } = require('../utils/eventVersion');

const { contentFields, isLegacy, publishedContent } = require('../utils/eventContent');
const admission = require('../utils/draftLifecycleAdmission');

const rawOptions = { promoteLongs: false };

async function validateFields(raw, fields) {
  try {
    const candidate = new Event({ ...raw, ...fields });
    await candidate.validate();
    const values = candidate.toObject();
    return Object.fromEntries(Object.keys(fields).filter(name => FIELDS.includes(name)).map(name => [name, values[name]]));
  } catch {
    throw new EventError('Invitation fields are invalid');
  }
}

async function createEvent(fields, reservedId, metadata = {}) {
  const now = new Date();
  const candidate = new Event({ ...fields, ...(reservedId ? { _id: new ObjectId(reservedId) } : {}),
    writeRevision: 0n, contentModelVersion: 2, publishedSnapshot: null, draftSavedAt: now, ...metadata });
  try { await candidate.validate(); } catch { throw new EventError('Invitation fields are invalid'); }
  const raw = candidate.toObject();
  raw.writeRevision = Long.ZERO;
  raw.createdAt = now;
  raw.updatedAt = now;
  raw.__v = 0;
  for (const name of Object.keys(raw)) {
    if (raw[name] === undefined) delete raw[name];
  }
  await Event.collection.insertOne(raw);
  return raw;
}

async function findOwnedEventById(id, owner) {
  return Event.collection.findOne({ _id: new ObjectId(id), owner: new ObjectId(owner) }, rawOptions);
}

function findEventById(id) {
  // Internal association check only. Never return another owner's record as a DTO.
  return Event.collection.findOne({ _id: new ObjectId(id) }, rawOptions);
}

async function applyConditionalUpdate(raw, owner, update, contentWrite = false) {
  const filter = conditionalFilter(raw, new ObjectId(owner));
  if (contentWrite) admission.guardActive(raw, filter);
  const result = await Event.collection.findOneAndUpdate(
    filter,
    update,
    { ...rawOptions, returnDocument: 'after', includeResultMetadata: false, upsert: false, collation: { locale: 'simple' } },
  );
  if (!result) throw new EventError('Saved invitation changed. Review the server version before continuing.', 409);
  return result;
}

function conditionalWrite(raw, owner, changes, now = new Date()) {
  return applyConditionalUpdate(raw, owner, {
    $set: { ...changes, updatedAt: now }, $inc: { writeRevision: Long.ONE },
  }, true);
}

function fenceOwnedEvent(raw, owner) {
  return applyConditionalUpdate(raw, owner, { $inc: { writeRevision: Long.ONE } });
}

async function updateOwnedEvent(raw, owner, fields) {
  let publishedSnapshot = raw.publishedSnapshot;
  if (isLegacy(raw)) {
    publishedSnapshot = raw.status === 'published'
      ? { fields: contentFields(raw), publishedAt: null, sourceWriteRevision: null } : null;
  }
  try {
    publishedContent(isLegacy(raw) ? { ...raw, contentModelVersion: 2, publishedSnapshot } : raw);
  } catch {
    throw new EventError('Published invitation requires review', 503);
  }
  const canonical = await validateFields(raw, fields);
  return conditionalWrite(raw, owner, {
    ...canonical, contentModelVersion: 2, draftSavedAt: new Date(),
    ...(isLegacy(raw) ? { publishedSnapshot } : {}),
  });
}

async function publishOwnedEvent(raw, owner, slug) {
  if (!isLegacy(raw)) {
    try { publishedContent(raw); } catch { throw new EventError('Published invitation requires review', 503); }
  }
  await validateFields(raw, {});
  const sourceWriteRevision = raw.writeRevision?.toString() || null;
  const publishedSnapshot = { fields: contentFields(raw), publishedAt: new Date(), sourceWriteRevision };
  try {
    publishedContent({ ...raw, status: 'published', contentModelVersion: 2, publishedSnapshot });
  } catch {
    throw new EventError('Published invitation requires review', 503);
  }
  return conditionalWrite(raw, owner, {
    status: 'published', contentModelVersion: 2,
    publishedSnapshot,
    ...(slug ? { slug } : {}),
  });
}

function findEventBySlug(slug) {
  return Event.collection.findOne({ slug, status: 'published' }, rawOptions);
}

async function listOwnedEvents(owner, limit, cursor) {
  const filter = { owner: new ObjectId(owner), status: { $in: ['draft', 'published', 'unpublished'] } };
  if (cursor) filter.$or = [
    { createdAt: { $lt: new Date(cursor.createdAt) } },
    { createdAt: new Date(cursor.createdAt), _id: { $lt: new ObjectId(cursor.id) } },
  ];
  const projection = Object.fromEntries(['_id', 'owner', ...FIELDS, 'status', 'slug', 'createdAt', 'updatedAt',
    'contentModelVersion', 'publishedSnapshot', 'writeRevision', 'lifecycle', 'entitlementProtection'].map(name => [name, 1]));
  return Event.collection.find(filter, { projection }).sort({ createdAt: -1, _id: -1 }).limit(limit + 1).toArray();
}

module.exports = {
  createEvent, findOwnedEventById, findEventById, updateOwnedEvent, publishOwnedEvent, conditionalWrite, fenceOwnedEvent,
  validateFields, listOwnedEvents, findEventBySlug,
  findPublishedEventById: async id => {
    const raw = await Event.collection.findOne({ _id: new ObjectId(id), status: 'published' }, rawOptions);
    if (!raw) return null;
    try { return publishedContent(raw) ? { _id: raw._id } : null; } catch { return null; }
  },
};
