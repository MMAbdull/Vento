const assert = require('node:assert/strict');
const { test, beforeEach } = require('node:test');
const { randomUUID } = require('node:crypto');
const { ObjectId, Long, BSON } = require('mongoose').mongo;
const Event = require('../models/Event');
const DraftRecovery = require('../models/DraftRecovery');
const events = require('../services/eventService');
const recovery = require('../services/draftRecoveryService');
const saves = require('../services/draftSaveService');
const lifecycle = require('../services/draftLifecycleService');
const eventVersion = require('../utils/eventVersion');
const copyVersion = require('../utils/draftRecoveryVersion');
const admission = require('../utils/draftLifecycleAdmission');
const { DAY_MS } = require('../utils/draftLifecycle');
const { EventCollectionDouble, clone } = require('../testSupport/eventCollection');

const owner = new ObjectId().toHexString();
const fields = { eventType: 'birthday', title: 'Lifecycle integration', date: '2027-01-01', time: '18:00',
  venue: 'Synthetic', message: '', language: 'en', theme: 'classic-rose' };
let eventRows, copies;

beforeEach(() => {
  eventRows = new EventCollectionDouble();
  copies = new EventCollectionDouble();
  for (const [model, collection] of [[Event, eventRows], [DraftRecovery, copies]]) {
    for (const method of ['findOne', 'findOneAndUpdate', 'find']) model.collection[method] = collection[method].bind(collection);
    model.collection.insertOne = async raw => {
      if (collection.rows.some(row => String(row._id) === String(raw._id))) throw Object.assign(Error('duplicate'), { code: 11000 });
      return collection.insertOne(raw);
    };
  }
});

async function open() {
  return (await recovery.open(owner, { workspaceKey: randomUUID() })).data;
}
async function reserve(copy) {
  return saves.reserve(copy.id, owner, { requestId: randomUUID(), fields,
    expectedContentTag: copy.contentTag, expectedEventTag: copy.manualBaseline?.contentTag ?? null });
}
function command(result) {
  return { intentId: result.recovery.saveIntent.id, expectedContentTag: result.recovery.contentTag };
}
function age(raw, days) {
  raw.lifecycle.enrolledAt = new Date(Date.now() - days * DAY_MS);
  raw.entitlementProtection.verifiedAt = raw.lifecycle.enrolledAt;
}

test('new owner scopes enroll once; duplicate open and legacy scopes never renew or reclassify', async () => {
  const workspaceKey = randomUUID();
  await recovery.open(owner, { workspaceKey });
  const before = BSON.serialize(copies.rows[0]);
  assert.equal(copies.rows[0].entitlementProtection.state, 'verified-unpaid');
  await recovery.open(owner, { workspaceKey });
  assert.ok(before.equals(BSON.serialize(copies.rows[0])));
  delete copies.rows[0].lifecycle;
  delete copies.rows[0].entitlementProtection;
  await recovery.open(owner, { workspaceKey });
  assert.equal(Object.hasOwn(copies.rows[0], 'lifecycle'), false);
  assert.equal(Object.hasOwn(copies.rows[0], 'entitlementProtection'), false);
});

test('first manual Save transfers established enrollment, receipt and activity, not a new clock', async () => {
  await open();
  age(copies.rows[0], 12);
  copies.rows[0].createdAt = copies.rows[0].lifecycle.enrolledAt;
  copies.rows[0].lastMeaningfulActivityAt = new Date(Date.now() - DAY_MS);
  const original = clone(copies.rows[0]);
  const reserved = await reserve(copyVersion.dto(original));
  const saved = await saves.execute(original._id, owner, command(reserved));
  assert.equal(saved.state, 'saved');
  assert.equal(String(eventRows.rows[0]._id), String(original.eventId));
  assert.deepEqual(eventRows.rows[0].lifecycle, { ...original.lifecycle, lastMeaningfulActivityAt: original.lastMeaningfulActivityAt });
  assert.deepEqual(eventRows.rows[0].entitlementProtection, original.entitlementProtection);
  assert.equal(eventRows.rows.length, 1);
  await saves.execute(original._id, owner, command(reserved));
  assert.equal(eventRows.rows.length, 1);
});

test('old unclassified copy and pre-M6 intent remain exempt through first Save', async () => {
  await open();
  delete copies.rows[0].lifecycle;
  delete copies.rows[0].entitlementProtection;
  const reserved = await reserve(copyVersion.dto(copies.rows[0]));
  const saved = await saves.execute(copies.rows[0]._id, owner, command(reserved));
  assert.equal(saved.state, 'saved');
  assert.equal(Object.hasOwn(eventRows.rows[0], 'lifecycle'), false);
  assert.equal(Object.hasOwn(eventRows.rows[0], 'entitlementProtection'), false);
});

for (const days of [30, 37]) {
  test(`day ${days} rejects fresh autosave, reservation, direct Save and Publish without losing data`, async () => {
    await open(); age(copies.rows[0], days);
    const copy = copyVersion.dto(copies.rows[0]);
    const before = BSON.serialize(copies.rows[0]);
    await assert.rejects(recovery.update(copy.id, owner, { fields, expectedContentTag: copy.contentTag }), { code: 'LIFECYCLE_EXPIRED' });
    await assert.rejects(reserve(copy), { code: 'LIFECYCLE_EXPIRED' });
    assert.ok(before.equals(BSON.serialize(copies.rows[0])));
    const event = await events.createEvent({ ...fields, owner });
    age(eventRows.rows[0], days);
    const tag = eventVersion.contentTag(eventRows.rows[0]);
    await assert.rejects(events.updateOwnedEvent(event._id, owner, { title: 'Forbidden' }, tag), { code: 'LIFECYCLE_EXPIRED' });
    await assert.rejects(events.publishOwnedEvent(event._id, owner, tag), { code: 'LIFECYCLE_EXPIRED' });
    assert.equal(eventRows.rows[0].publishedSnapshot, null);
  });
}

test('reserved but unexecuted first creation pauses after expiry and retains immutable intent', async () => {
  const copy = await open();
  const reserved = await reserve(copy);
  age(copies.rows[0], 31);
  const current = copyVersion.dto(copies.rows[0]);
  const before = BSON.serialize(copies.rows[0]);
  await assert.rejects(saves.execute(copy.id, owner, { ...command(reserved), expectedContentTag: current.contentTag }), { code: 'LIFECYCLE_EXPIRED' });
  const checked = await saves.reconcile(copy.id, owner, { intentId: reserved.recovery.saveIntent.id, expectedContentTag: current.contentTag });
  assert.equal(checked.state, 'reserved');
  assert.ok(before.equals(BSON.serialize(copies.rows[0])));
  assert.equal(eventRows.rows.length, 0);
});

test('interrupted first-create continuation must make a new database-time guarded claim', async () => {
  const copy = await open();
  const reserved = await reserve(copy);
  const intent = { ...copies.rows[0].saveIntent, state: 'attempted', attemptedAt: new Date() };
  copies.rows[0].saveIntent = intent;
  copies.rows[0].writeRevision = copies.rows[0].writeRevision.add(Long.ONE);
  const current = copyVersion.dto(copies.rows[0]);
  const before = BSON.serialize(copies.rows[0]);
  DraftRecovery.collection.findOneAndUpdate = async filter => {
    assert.equal(filter.$and.at(-1).$expr.$and[0].$gte[0], '$$NOW');
    return null; // Database admission changed after the earlier owner read.
  };
  await assert.rejects(saves.execute(copy.id, owner, { ...command(reserved), expectedContentTag: current.contentTag,
    continueFirstCreate: true }), { statusCode: 409 });
  assert.ok(before.equals(BSON.serialize(copies.rows[0])));
  assert.equal(eventRows.rows.length, 0);
});

test('lost acknowledgement can reconcile a committed Event after expiry without repeating Save', async () => {
  const copy = await open();
  const reserved = await reserve(copy);
  const original = DraftRecovery.collection.findOneAndUpdate;
  DraftRecovery.collection.findOneAndUpdate = async (filter, update, options) => {
    if (update.$set?.lastSave) throw Error('Synthetic lost acknowledgement');
    return original(filter, update, options);
  };
  const pending = await saves.execute(copy.id, owner, command(reserved));
  assert.equal(pending.state, 'uncertain');
  DraftRecovery.collection.findOneAndUpdate = original;
  age(eventRows.rows[0], 31);
  const writes = eventRows.writes;
  const checked = await saves.reconcile(copy.id, owner, { intentId: reserved.recovery.saveIntent.id,
    expectedContentTag: pending.recovery.contentTag });
  assert.equal(checked.state, 'saved');
  assert.equal(eventRows.writes, writes);
  assert.equal(checked.recovery.saveIntent, null);
});

test('saved Event authority blocks a newly opened legacy-looking copy from bypassing expiry', async () => {
  const event = await events.createEvent({ ...fields, owner });
  age(eventRows.rows[0], 31);
  const copy = (await recovery.open(owner, { eventId: event._id })).data;
  assert.equal(Object.hasOwn(copies.rows[0], 'lifecycle'), false);
  await assert.rejects(recovery.update(copy.id, owner, { fields, expectedContentTag: copy.contentTag }), { code: 'LIFECYCLE_EXPIRED' });
  await assert.rejects(reserve(copy), { code: 'LIFECYCLE_EXPIRED' });
});

test('published and paid authorities preserve normal Save/autosave and frozen public state', async () => {
  const created = await events.createEvent({ ...fields, owner });
  const published = await events.publishOwnedEvent(created._id, owner, created.contentTag);
  const frozen = BSON.serialize(eventRows.rows[0].publishedSnapshot);
  age(eventRows.rows[0], 50);
  const copy = (await recovery.open(owner, { eventId: created._id })).data;
  await recovery.update(copy.id, owner, { fields: { ...fields, title: 'Private' }, expectedContentTag: copy.contentTag });
  const saved = await events.updateOwnedEvent(created._id, owner, { title: 'Manual private' }, eventVersion.contentTag(eventRows.rows[0]));
  assert.equal(saved.slug, published.slug);
  assert.ok(frozen.equals(BSON.serialize(eventRows.rows[0].publishedSnapshot)));
  eventRows.rows[0].status = 'draft'; eventRows.rows[0].publishedSnapshot = null;
  eventRows.rows[0].entitlementProtection = { version: 1, state: 'paid-protected', source: 'stage6-entitlement-v1', verifiedAt: new Date() };
  await events.updateOwnedEvent(created._id, owner, { title: 'Paid private' }, eventVersion.contentTag(eventRows.rows[0]));
});

test('stale tag cannot overwrite a concurrent protection grant', async () => {
  const event = await events.createEvent({ ...fields, owner });
  eventRows.rows[0].entitlementProtection = { version: 1, state: 'paid-protected', source: 'stage6-entitlement-v1', verifiedAt: new Date() };
  eventRows.rows[0].writeRevision = Long.ONE;
  await assert.rejects(events.updateOwnedEvent(event._id, owner, { title: 'Stale' }, event.contentTag), { statusCode: 409 });
  assert.equal(eventRows.rows[0].entitlementProtection.state, 'paid-protected');
});

test('explicit recovery reopens content admission without saving fields', async () => {
  const event = await events.createEvent({ ...fields, owner });
  age(eventRows.rows[0], 31);
  const recovered = await lifecycle.recoverEvent(event._id, owner, { expectedContentTag: eventVersion.contentTag(eventRows.rows[0]) });
  assert.equal(recovered.data.title, fields.title);
  assert.equal(admission.permission(eventRows.rows[0]).state, 'active');
  const saved = await events.updateOwnedEvent(event._id, owner, { title: 'Explicit later Save' }, recovered.data.contentTag);
  assert.equal(saved.title, 'Explicit later Save');
});
