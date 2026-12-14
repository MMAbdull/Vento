// Explicit synthetic M6-05 browser fixtures only. No dotenv, fallback or cleanup.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const mongoose = require('mongoose');
const { approvedUri } = require('./m4Guard.cjs');
const uri = approvedUri(process.env.VENTO_STAGE3_TEST_URI);
const stageFinal = process.argv.includes('--m7');
const finalVerification = stageFinal || process.argv.includes('--m606');
assert.match(uri, stageFinal ? /^mongodb:\/\/127\.0\.0\.1:37147\/vento_m4_stage3_at_m7_20261214_[a-f0-9]+$/
  : finalVerification ? /^mongodb:\/\/127\.0\.0\.1:37147\/vento_m4_stage3_at_m606_20261213_[a-f0-9]+$/
  : /^mongodb:\/\/127\.0\.0\.1:37147\/vento_m4_stage3_at_m605_20261213_[a-f0-9]+$/);
const Event = require('../models/Event');
const DraftRecovery = require('../models/DraftRecovery');
const events = require('../services/eventService');
const recovery = require('../services/draftRecoveryService');
const saves = require('../services/draftSaveService');
const { DAY_MS } = require('../utils/draftLifecycle');
const fields = { eventType: 'birthday', title: '', date: '2027-01-01', time: '18:00',
  venue: 'M605 synthetic venue', message: '', language: 'en', theme: 'classic-rose' };

async function main() {
  await mongoose.connect(uri, { autoIndex: false, autoCreate: false, serverSelectionTimeoutMS: 2000 });
  const db = mongoose.connection.db;
  assert.equal((await db.admin().command({ getCmdLineOpts: 1 })).parsed.net.bindIp, '127.0.0.1');
  assert.equal((await db.admin().command({ getParameter: 1, ttlMonitorEnabled: 1 })).ttlMonitorEnabled, false);
  const owner = await db.collection('users').findOne({ email: 'at-owner-a@example.test' });
  assert.ok(owner && owner.status === 'active', 'Existing isolated suite owner required');
  const ownerId = String(owner._id);
  if (stageFinal && process.argv.includes('--boundary')) {
    const item = await events.createEvent({ ...fields, title: `M7 boundary fixture ${randomUUID()}`, owner: ownerId });
    const enrolledAt = new Date(Date.now() - 30 * DAY_MS + 120000);
    await Event.collection.updateOne({ _id: new mongoose.mongo.ObjectId(item._id) }, {
      $set: { 'lifecycle.enrolledAt': enrolledAt, 'entitlementProtection.verifiedAt': enrolledAt },
    });
    console.log(JSON.stringify({ id: item._id, expiresAt: new Date(enrolledAt.getTime() + 30 * DAY_MS) }));
    return;
  }
  if (finalVerification && process.argv.includes('--journey')) {
    const journey = await Event.collection.findOne({ owner: owner._id, title: stageFinal ? 'M7 guest journey' : 'M606 guest journey' }, { promoteLongs: false });
    assert.ok(journey, 'The browser guest journey must explicitly Save first');
    const progress = await DraftRecovery.collection.findOne({ owner: owner._id, eventId: journey._id }, { promoteLongs: false });
    assert.ok(progress);
    assert.equal(journey.entitlementProtection.state, 'verified-unpaid');
    assert.deepEqual(journey.entitlementProtection, progress.entitlementProtection);
    assert.equal(journey.lifecycle.enrolledAt.getTime(), progress.lifecycle.enrolledAt.getTime());
    assert.equal(await Event.collection.countDocuments({ _id: progress.eventId }), 1);
    console.log(JSON.stringify({ id: String(journey._id), reservedIdentityMatches: journey._id.equals(progress.eventId),
      enrollmentTransferMatches: true, enrollment: journey.lifecycle.enrolledAt.toISOString(),
      eventActivity: journey.lifecycle.lastMeaningfulActivityAt?.toISOString() ?? null,
      copyActivity: progress.lastMeaningfulActivityAt?.toISOString() ?? null, revision: journey.writeRevision.toString(),
      hasPublishedVersion: journey.publishedSnapshot !== null }, null, 2));
    return;
  }
  if (process.argv.includes('--verify')) {
    const items = await Event.collection.find({ owner: owner._id, title: /^M605 / }, { promoteLongs: false }).toArray();
    const copies = await DraftRecovery.collection.find({ owner: owner._id, 'fields.title': /^M605 / }, { promoteLongs: false }).toArray();
    const active = items.find(item => item.title === 'M605 active');
    assert.equal(active.status, 'published');
    assert.equal(active.publishedSnapshot.fields.message, 'M605 second private saved message');
    assert.equal(active.message, 'M605 second private saved message');
    assert.ok(active.lifecycle.lastMeaningfulActivityAt instanceof Date);
    const expired = items.find(item => item.title === 'M605 expired');
    assert.ok(expired.lifecycle.lastMeaningfulActivityAt instanceof Date);
    assert.equal(expired.message, '');
    assert.equal(expired.writeRevision.toString(), '1');
    const closed = items.find(item => item.title === 'M605 closed');
    assert.equal(closed.writeRevision.toString(), '0');
    assert.equal(closed.lifecycle.lastMeaningfulActivityAt, undefined);
    const pending = copies.find(item => item.fields.title === 'M605 unresolved first Save');
    assert.ok(pending.saveIntent);
    assert.equal(pending.fields.message, '');
    assert.equal(await Event.collection.countDocuments({ _id: pending.eventId }), 0);
    const committed = copies.find(item => item.fields.title === 'M605 committed first Save');
    assert.equal(committed.saveIntent, null);
    assert.equal(committed.lastSave.outcome, 'saved');
    assert.equal(await Event.collection.countDocuments({ _id: committed.eventId }), 1);
    const neverSaved = copies.find(item => item.fields.title === 'M605 never saved');
    assert.ok(neverSaved.lastMeaningfulActivityAt instanceof Date);
    assert.equal(neverSaved.fields.message, '');
    assert.equal(await Event.collection.countDocuments({ _id: neverSaved.eventId }), 0);
    if (finalVerification) {
      const policy = require('../services/draftLifecycleService');
      const paid = await Event.collection.findOne({ owner: owner._id, title: 'M606 paid protection fixture' }, { promoteLongs: false });
      const unknown = await Event.collection.findOne({ owner: owner._id, title: 'M606 unknown legacy fixture' }, { promoteLongs: false });
      assert.equal((await policy.readEvent(String(paid._id), ownerId)).lifecycle.state, 'protected');
      assert.equal((await policy.readEvent(String(unknown._id), ownerId)).lifecycle.state, 'exempt-unknown');
      assert.equal(Object.hasOwn(unknown, 'lifecycle'), false);
      assert.equal(Object.hasOwn(unknown, 'entitlementProtection'), false);
    }
    if (stageFinal) {
      const boundaryItems = await Event.collection.find({ owner: owner._id, title: /^M7 boundary fixture/ }, { promoteLongs: false }).toArray();
      assert.ok(boundaryItems.length > 0);
      for (const item of boundaryItems) {
        assert.equal(item.writeRevision.toString(), '0');
        assert.equal(item.message, '');
        assert.equal(item.status, 'draft');
        assert.equal(item.publishedSnapshot, null);
      }
      const response = await db.collection('rsvps').findOne({ event: active._id, guestName: 'M7 anonymous synthetic guest' });
      assert.equal(response?.status, 'not-attending');
      assert.equal(response.guestCount, 0);
      assert.equal(typeof response.guestCount, 'number');
    }
    console.log(JSON.stringify({ database: db.databaseName,
      browserPersistenceChecks: 6,
      classificationChecks: finalVerification ? 2 : 0,
      events: items.map(item => ({ id: String(item._id), title: item.title, revision: item.writeRevision.toString(),
        status: item.status, activityAccepted: item.lifecycle.lastMeaningfulActivityAt != null,
        publicMessage: item.publishedSnapshot?.fields.message ?? null })),
      drafts: copies.map(item => ({ title: item.fields.title, pendingIntent: item.saveIntent !== null, activityAccepted: item.lastMeaningfulActivityAt !== null })) }, null, 2));
    return;
  }
  assert.equal(await Event.collection.countDocuments({ owner: owner._id, title: /^M605 / }), 0, 'Fixtures must not be repeated');
  async function age(model, id, days) {
    const enrolledAt = new Date(Date.now() - days * DAY_MS);
    await model.collection.updateOne({ _id: id }, { $set: { 'lifecycle.enrolledAt': enrolledAt,
      'entitlementProtection.verifiedAt': enrolledAt } });
  }
  for (const [title, days] of [['M605 active', 1], ['M605 expired', 31], ['M605 closed', 38]]) {
    const item = await events.createEvent({ ...fields, title, owner: ownerId });
    await age(Event, new mongoose.mongo.ObjectId(item._id), days);
  }
  for (const title of ['M605 never saved', 'M605 unresolved first Save', 'M605 committed first Save']) {
    let item = (await recovery.open(ownerId, { workspaceKey: randomUUID() })).data;
    item = await recovery.update(item.id, ownerId, { fields: { ...fields, title }, expectedContentTag: item.contentTag });
    if (title !== 'M605 never saved') {
      const reserved = await saves.reserve(item.id, ownerId, { requestId: randomUUID(), fields: { ...fields, title },
        expectedContentTag: item.contentTag, expectedEventTag: null });
      if (title === 'M605 committed first Save') {
        const native = DraftRecovery.collection.findOneAndUpdate;
        DraftRecovery.collection.findOneAndUpdate = function (filter, update, options) {
          if (update.$set?.lastSave) throw Error('Synthetic acknowledgement loss');
          return native.call(this, filter, update, options);
        };
        try {
          assert.equal((await saves.execute(item.id, ownerId, { intentId: reserved.recovery.saveIntent.id,
            expectedContentTag: reserved.recovery.contentTag })).state, 'uncertain');
        } finally { DraftRecovery.collection.findOneAndUpdate = native; }
        await age(Event, new mongoose.mongo.ObjectId(item.eventId), 31);
      }
    }
    await age(DraftRecovery, item.id, 31);
  }
  if (finalVerification) {
    const paid = await events.createEvent({ ...fields, title: 'M606 paid protection fixture', owner: ownerId });
    await age(Event, new mongoose.mongo.ObjectId(paid._id), 100);
    await Event.collection.updateOne({ _id: new mongoose.mongo.ObjectId(paid._id) }, { $set: { entitlementProtection: {
      version: 1, state: 'paid-protected', source: 'stage6-entitlement-v1', verifiedAt: new Date() } } });
    const unknown = await events.createEvent({ ...fields, title: 'M606 unknown legacy fixture', owner: ownerId });
    await Event.collection.updateOne({ _id: new mongoose.mongo.ObjectId(unknown._id) }, { $unset: { lifecycle: '', entitlementProtection: '' } });
  }
  console.log(finalVerification ? 'Created eight M606 owner-only synthetic lifecycle fixtures; records retained.'
    : 'Created six M605 owner-only synthetic lifecycle fixtures; records retained.');
}
main().catch(error => { console.error(error.message); process.exitCode = 1; }).finally(() => mongoose.disconnect());
