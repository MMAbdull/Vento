const DraftRecovery = require('../models/DraftRecovery');
const { ObjectId, Long } = require('mongoose').mongo;
const { conditionalFilter, assertRecord, revision } = require('../utils/draftRecoveryVersion');
const { EventError } = require('../utils/eventVersion');
const admission = require('../utils/draftLifecycleAdmission');

const options = { promoteLongs: false };
const ownerId = owner => new ObjectId(owner);

async function findOwned(id, owner) {
  return DraftRecovery.collection.findOne({ _id: id, owner: ownerId(owner) }, options);
}

async function findForEvent(eventId, owner) {
  return DraftRecovery.collection.findOne({ eventId: new ObjectId(eventId), owner: ownerId(owner) }, options);
}

function findAssociations(eventId) {
  return DraftRecovery.collection.find({ eventId: new ObjectId(eventId) }, options).limit(2).toArray();
}

function findPendingSave(eventId, owner) {
  return DraftRecovery.collection.findOne({ eventId: new ObjectId(eventId), owner: ownerId(owner), saveIntent: { $ne: null } }, options);
}

async function initialize(raw) {
  assertRecord(raw);
  const candidate = new DraftRecovery(raw);
  await candidate.validate();
  try {
    await DraftRecovery.collection.insertOne(raw);
    return { raw, created: true };
  } catch (error) {
    if (error.code !== 11000) throw error;
    const existing = await findOwned(raw._id, String(raw.owner));
    if (!existing) throw new EventError('Working-copy identity requires review', 503);
    return { raw: existing, created: false };
  }
}

async function write(raw, owner, update, contentWrite = false) {
  const filter = conditionalFilter(raw, ownerId(owner));
  if (contentWrite) admission.guardActive(raw, filter);
  const result = await DraftRecovery.collection.findOneAndUpdate(filter, update,
    { ...options, returnDocument: 'after', includeResultMetadata: false, upsert: false, collation: { locale: 'simple' } });
  if (!result) throw new EventError('Working copy changed; review the current version', 409);
  return result;
}

function updateFields(raw, owner, fields, contentWrite = true) {
  return write(raw, owner, { $set: { fields, updatedAt: new Date() }, $inc: { writeRevision: Long.ONE } }, contentWrite);
}

function fence(raw, owner) {
  revision(raw, true, true);
  return write(raw, owner, { $inc: { writeRevision: Long.ONE } });
}

function activity(raw, owner, now) {
  return write(raw, owner, { $set: { lastMeaningfulActivityAt: new Date(now) }, $inc: { writeRevision: Long.ONE } });
}

function saveState(raw, owner, changes, contentWrite = false) {
  if (Object.keys(changes).some(name => !['saveIntent', 'lastSave', 'manualBaseline'].includes(name))) {
    throw new EventError('Invalid Save state transition', 503);
  }
  const updatedAt = new Date();
  assertRecord({ ...raw, ...changes, updatedAt });
  return write(raw, owner, { $set: { ...changes, updatedAt }, $inc: { writeRevision: Long.ONE } }, contentWrite);
}

function reserveIntent(raw, owner, saveIntent, fields, contentWrite = true) {
  const updatedAt = new Date();
  const changes = { saveIntent, updatedAt, ...(fields === undefined ? {} : { fields }) };
  assertRecord({ ...raw, ...changes });
  return write(raw, owner, { $set: changes, $inc: { writeRevision: Long.ONE } }, contentWrite);
}

async function list(owner, limit, cursor) {
  const filter = { owner: ownerId(owner) };
  if (cursor) filter.$or = [{ createdAt: { $lt: new Date(cursor.createdAt) } },
    { createdAt: new Date(cursor.createdAt), _id: { $lt: cursor.id } }];
  return DraftRecovery.collection.find(filter, options).sort({ createdAt: -1, _id: -1 }).limit(limit + 1).toArray();
}

module.exports = { findOwned, findForEvent, findAssociations, findPendingSave, initialize, updateFields, fence, activity, reserveIntent, saveState, list };
