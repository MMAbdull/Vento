const Event = require('../models/Event');
const DraftRecovery = require('../models/DraftRecovery');
const { ObjectId, Long } = require('mongoose').mongo;
const events = require('../utils/eventVersion');
const copies = require('../utils/draftRecoveryVersion');
const { INACTIVITY_MS, RECOVERY_MS } = require('../utils/draftLifecycle');
const { expirationProtection } = require('../services/invitationEntitlements');

// Database-time admission and timestamp assignment share the same $$NOW value.
// No timestamps/hooks, upsert, content setters or cross-document transaction.
async function write(raw, owner, mode, workingCopy) {
  const version = workingCopy ? copies : events;
  version.revision(raw, true);
  const filter = version.conditionalFilter(raw, new ObjectId(owner));
  const protection = expirationProtection(raw, { ownerId: owner,
    invitationId: String(workingCopy ? raw.eventId : raw._id) });
  if (protection.decision !== 'verified-unpaid' || raw.status === 'published' || raw.publishedSnapshot != null) {
    throw new events.EventError('Invitation is protected from draft lifecycle transitions', 409);
  }
  const path = workingCopy ? 'lastMeaningfulActivityAt' : 'lifecycle.lastMeaningfulActivityAt';
  const activity = workingCopy ? raw.lastMeaningfulActivityAt : raw.lifecycle.lastMeaningfulActivityAt;
  const anchor = activity ?? raw.lifecycle.enrolledAt;
  const expires = new Date(anchor.getTime() + INACTIVITY_MS);
  const until = new Date(expires.getTime() + RECOVERY_MS);
  const time = mode === 'recover'
    ? [{ $gte: ['$$NOW', expires] }, { $lt: ['$$NOW', until] }]
    : [{ $gte: ['$$NOW', anchor] }, { $lt: ['$$NOW', expires] }];
  if (mode === 'activity' && activity) {
    time.push({ $gte: ['$$NOW', new Date(activity.getTime() + 60000)] });
  }
  filter.$and.push({ $expr: { $and: time } });
  const pipeline = [{ $set: {
    [path]: '$$NOW',
    writeRevision: { $add: [{ $ifNull: ['$writeRevision', { $literal: Long.ZERO }] }, { $literal: Long.ONE }] },
  } }];
  const model = workingCopy ? DraftRecovery : Event;
  return model.collection.findOneAndUpdate(filter, pipeline, {
    promoteLongs: false, returnDocument: 'after', includeResultMetadata: false,
    upsert: false, collation: { locale: 'simple' },
  });
}

module.exports = {
  recoverEvent: (raw, owner) => write(raw, owner, 'recover', false),
  activityEvent: (raw, owner) => write(raw, owner, 'activity', false),
  activityCopy: (raw, owner) => write(raw, owner, 'activity', true),
  recoverCopy: (raw, owner) => write(raw, owner, 'recover', true),
};
