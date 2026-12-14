// Final M6 native coverage. Invoked after the harness's fresh loopback/TTL guard.
const assert = require('node:assert/strict');
const { randomUUID, createHash } = require('node:crypto');
const { Long, BSON } = require('mongoose').mongo;
const Event = require('../models/Event');
const DraftRecovery = require('../models/DraftRecovery');
const events = require('../services/eventService');
const recovery = require('../services/draftRecoveryService');
const saves = require('../services/draftSaveService');
const lifecycle = require('../services/draftLifecycleService');
const eventVersion = require('../utils/eventVersion');
const copyVersion = require('../utils/draftRecoveryVersion');
const intents = require('../utils/draftSaveIntent');
const { DAY_MS } = require('../utils/draftLifecycle');

const fields = { eventType: 'birthday', title: 'M606 native content', date: '2027-01-01', time: '18:00',
  venue: 'Synthetic M606', message: '', language: 'en', theme: 'classic-rose' };
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
function barrier() {
  let release, entered, timer;
  const started = new Promise((resolve, reject) => {
    entered = resolve;
    timer = setTimeout(() => reject(Error('Native write did not reach the test barrier')), 10000);
  });
  return { gate: new Promise(resolve => { release = resolve; }), started,
    release: () => { clearTimeout(timer); release(); },
    entered: () => { clearTimeout(timer); entered(); } };
}

module.exports = async function verify({ check, owner, event, copy, readEvent, readCopy }) {
  await check('M606 paid protection is invitation-specific and does not exempt an unpaid sibling', async () => {
    const paid = event(); const unpaid = event();
    paid.entitlementProtection = { ...paid.entitlementProtection, state: 'paid-protected', source: 'stage6-entitlement-v1' };
    await Event.collection.insertMany([paid, unpaid]);
    assert.equal((await lifecycle.readEvent(String(paid._id), owner.id)).lifecycle.state, 'protected');
    assert.equal((await lifecycle.readEvent(String(unpaid._id), owner.id)).lifecycle.state, 'expired-recoverable');
    await events.updateOwnedEvent(String(paid._id), owner.id, { title: 'Protected private Save' }, eventVersion.contentTag(paid));
    await assert.rejects(events.updateOwnedEvent(String(unpaid._id), owner.id, { title: 'Not authorized by sibling purchase' }, eventVersion.contentTag(unpaid)), { code: 'LIFECYCLE_EXPIRED' });
    assert.ok(BSON.serialize(await readEvent(unpaid._id)).equals(BSON.serialize(unpaid)));
  });

  await check('M606 unknown legacy remains exempt through read, private Save and explicit Publish', async () => {
    const raw = event(); delete raw.lifecycle; delete raw.entitlementProtection;
    await Event.collection.insertOne(raw);
    assert.equal((await lifecycle.readEvent(String(raw._id), owner.id)).lifecycle.state, 'exempt-unknown');
    const saved = await events.updateOwnedEvent(String(raw._id), owner.id, { title: 'Legacy remains unclassified' }, eventVersion.contentTag(raw));
    const published = await events.publishOwnedEvent(String(raw._id), owner.id, saved.contentTag);
    const current = await readEvent(raw._id);
    assert.equal(Object.hasOwn(current, 'lifecycle'), false);
    assert.equal(Object.hasOwn(current, 'entitlementProtection'), false);
    const guest = await events.findEventBySlug(published.slug);
    for (const key of ['owner', 'lifecycle', 'entitlementProtection', 'writeRevision', 'contentTag']) assert.equal(Object.hasOwn(guest, key), false);
  });

  await check('M606 an admitted first insert may settle late, without allowing a fresh expired continuation or duplicate', async () => {
    const raw = copy(); raw.lifecycle.enrolledAt = new Date(Date.now() - 30 * DAY_MS + 1200);
    await DraftRecovery.collection.insertOne(raw);
    const reserved = await saves.reserve(raw._id, owner.id, { requestId: randomUUID(), fields,
      expectedContentTag: copyVersion.contentTag(raw), expectedEventTag: null });
    const native = Event.collection.insertOne;
    const gate = barrier();
    Event.collection.insertOne = async function (candidate, ...args) {
      if (String(candidate._id) === String(raw.eventId)) { gate.entered(); await gate.gate; }
      return native.call(this, candidate, ...args);
    };
    let saving;
    try {
      saving = saves.execute(raw._id, owner.id, { intentId: reserved.recovery.saveIntent.id, expectedContentTag: reserved.recovery.contentTag });
      void saving.catch(() => {});
      await gate.started;
      await delay(1600);
      const pending = await readCopy(raw._id);
      await assert.rejects(saves.execute(raw._id, owner.id, { intentId: pending.saveIntent.id,
        expectedContentTag: copyVersion.contentTag(pending), continueFirstCreate: true }), { code: 'LIFECYCLE_EXPIRED' });
      await assert.rejects(lifecycle.recoverCopy(raw._id, owner.id, { expectedContentTag: copyVersion.contentTag(pending) }), { code: 'LIFECYCLE_PENDING_SAVE' });
      gate.release();
      const saved = await saving;
      assert.equal(saved.state, 'saved');
      const current = await readEvent(raw.eventId);
      assert.deepEqual(current.lifecycle, raw.lifecycle);
      assert.equal(await Event.collection.countDocuments({ _id: raw.eventId }), 1);
      assert.equal((await lifecycle.readEvent(String(raw.eventId), owner.id)).lifecycle.state, 'expired-recoverable');
      await assert.rejects(events.publishOwnedEvent(String(raw.eventId), owner.id, saved.event.contentTag), { code: 'LIFECYCLE_EXPIRED' });
      const newerCopy = await readCopy(raw._id);
      await assert.rejects(recovery.update(raw._id, owner.id, { fields, expectedContentTag: copyVersion.contentTag(newerCopy) }), { code: 'LIFECYCLE_EXPIRED' });
    } finally { gate.release(); if (saving) await saving.catch(() => {}); Event.collection.insertOne = native; }
  });

  await check('M606 an admitted Event-backed preservation may settle late but cannot renew Event or authorize the next write', async () => {
    const raw = event(); raw.lifecycle.enrolledAt = new Date(Date.now() - 30 * DAY_MS + 1200);
    await Event.collection.insertOne(raw);
    const item = (await recovery.open(owner.id, { eventId: String(raw._id) })).data;
    const before = BSON.serialize(await readEvent(raw._id));
    const native = DraftRecovery.collection.findOneAndUpdate;
    const gate = barrier();
    DraftRecovery.collection.findOneAndUpdate = async function (filter, update, options) {
      if (filter._id === item.id && update.$set?.fields) { gate.entered(); await gate.gate; }
      return native.call(this, filter, update, options);
    };
    let preserving;
    try {
      preserving = recovery.update(item.id, owner.id, { fields: { ...fields, message: 'Admitted before boundary' }, expectedContentTag: item.contentTag });
      void preserving.catch(() => {});
      await gate.started; await delay(1600); gate.release();
      const acknowledged = await preserving;
      assert.equal(acknowledged.fields.message, 'Admitted before boundary');
      assert.ok(before.equals(BSON.serialize(await readEvent(raw._id))));
      await assert.rejects(recovery.update(item.id, owner.id, { fields, expectedContentTag: acknowledged.contentTag }), { code: 'LIFECYCLE_EXPIRED' });
    } finally { gate.release(); if (preserving) await preserving.catch(() => {}); DraftRecovery.collection.findOneAndUpdate = native; }
  });

  await check('M606 protection winning against Recover invalidates the old exact metadata guard', async () => {
    const raw = event(); await Event.collection.insertOne(raw);
    const native = Event.collection.findOneAndUpdate;
    Event.collection.findOneAndUpdate = async function (...args) {
      await Event.collection.updateOne({ _id: raw._id }, { $set: { entitlementProtection: {
        version: 1, state: 'paid-protected', source: 'stage6-entitlement-v1', verifiedAt: new Date() } }, $inc: { writeRevision: Long.ONE } });
      return native.apply(this, args);
    };
    try {
      await assert.rejects(lifecycle.recoverEvent(String(raw._id), owner.id, { expectedContentTag: eventVersion.contentTag(raw) }), { code: 'LIFECYCLE_CONFLICT' });
      const current = await readEvent(raw._id);
      assert.equal(current.entitlementProtection.state, 'paid-protected');
      assert.deepEqual(current.lifecycle, raw.lifecycle);
      assert.equal(current.title, raw.title);
    } finally { Event.collection.findOneAndUpdate = native; }
  });

  await check('M606 pre-M6 encoded working tags and reserved durable intents execute without enrollment or hash rewrite', async () => {
    const raw = copy(); delete raw.lifecycle; delete raw.entitlementProtection;
    const keys = ['_id', 'owner', 'scopeKey', 'scopeKind', 'eventId', 'schemaVersion', 'fields', 'manualBaseline',
      'writeRevision', 'createdAt', 'updatedAt', 'lastMeaningfulActivityAt', 'saveIntent', 'lastSave'];
    const oldTag = () => `dr1:${raw._id}:${raw.writeRevision}:${createHash('sha256')
      .update(BSON.serialize(Object.fromEntries(keys.filter(key => Object.hasOwn(raw, key)).map(key => [key, raw[key]])))).digest('hex')}`;
    const reservationTag = oldTag();
    const requestId = randomUUID();
    raw.saveIntent = { id: intents.identity(raw._id, requestId, reservationTag), requestId, reservationTag,
      kind: 'create', eventId: raw.eventId, expectedEventTag: null, expectedRevision: null, baseline: null,
      fields, contentHash: intents.contentHash(fields), state: 'reserved', createdAt: new Date(), attemptedAt: null };
    raw.writeRevision = Long.ONE;
    const expected = oldTag();
    assert.equal(copyVersion.contentTag(raw), expected);
    await DraftRecovery.collection.insertOne(raw);
    const saved = await saves.execute(raw._id, owner.id, { intentId: raw.saveIntent.id, expectedContentTag: expected });
    assert.equal(saved.state, 'saved');
    assert.equal(saved.recovery.lastSave.reservationTag, reservationTag);
    const current = await readEvent(raw.eventId);
    assert.equal(Object.hasOwn(current, 'lifecycle'), false);
    assert.equal(Object.hasOwn(current, 'entitlementProtection'), false);
  });
};
