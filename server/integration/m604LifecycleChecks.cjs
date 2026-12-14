// Invoked only after m603Lifecycle's explicit URI/empty-database isolation guard.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { BSON } = require('mongoose').mongo;
const Event = require('../models/Event');
const DraftRecovery = require('../models/DraftRecovery');
const events = require('../services/eventService');
const recovery = require('../services/draftRecoveryService');
const saves = require('../services/draftSaveService');
const copyRepository = require('../repositories/draftRecoveryRepository');
const lifecycle = require('../services/draftLifecycleService');
const eventVersion = require('../utils/eventVersion');
const copyVersion = require('../utils/draftRecoveryVersion');
const { DAY_MS } = require('../utils/draftLifecycle');

module.exports = async function verify({ check, owner, event, copy, readEvent, readCopy }) {
  const fields = { eventType: 'birthday', title: 'M604 native', date: '2027-01-01', time: '18:00',
    venue: 'Synthetic', message: '', language: 'en', theme: 'classic-rose' };
  const reserve = item => saves.reserve(item.id, owner.id, { requestId: randomUUID(), fields,
    expectedContentTag: item.contentTag, expectedEventTag: item.manualBaseline?.contentTag ?? null });
  const command = result => ({ intentId: result.recovery.saveIntent.id, expectedContentTag: result.recovery.contentTag });

  await check('M604 fresh enrollment is insert-only and legacy duplicates never acquire a receipt', async () => {
    const workspaceKey = randomUUID();
    const first = (await recovery.open(owner.id, { workspaceKey })).data;
    const raw = await readCopy(first.id);
    assert.equal(raw.entitlementProtection.state, 'verified-unpaid');
    const before = BSON.serialize(raw);
    await recovery.open(owner.id, { workspaceKey });
    assert.ok(before.equals(BSON.serialize(await readCopy(first.id))));
    await DraftRecovery.collection.updateOne({ _id: first.id }, { $unset: { lifecycle: '', entitlementProtection: '' } });
    await recovery.open(owner.id, { workspaceKey });
    assert.equal(Object.hasOwn(await readCopy(first.id), 'lifecycle'), false);
    const saved = await saves.execute(first.id, owner.id, command(await reserve(copyVersion.dto(await readCopy(first.id)))));
    assert.equal(saved.state, 'saved');
    assert.equal(Object.hasOwn(await readEvent(raw.eventId), 'entitlementProtection'), false);
  });

  await check('M604 first Save transfers the original BSON clock/receipt and duplicate execution preserves identity', async () => {
    const raw = copy(); raw.lifecycle.enrolledAt = new Date(Date.now() - 12 * DAY_MS);
    raw.createdAt = raw.lifecycle.enrolledAt;
    raw.lastMeaningfulActivityAt = new Date(Date.now() - DAY_MS);
    await DraftRecovery.collection.insertOne(raw);
    const reserved = await reserve(copyVersion.dto(raw));
    const saved = await saves.execute(raw._id, owner.id, command(reserved));
    assert.equal(saved.state, 'saved');
    const persisted = await readEvent(raw.eventId);
    assert.deepEqual(persisted.lifecycle, { ...raw.lifecycle, lastMeaningfulActivityAt: raw.lastMeaningfulActivityAt });
    assert.deepEqual(persisted.entitlementProtection, raw.entitlementProtection);
    const before = BSON.serialize(persisted);
    await saves.execute(raw._id, owner.id, command(reserved));
    assert.ok(before.equals(BSON.serialize(await readEvent(raw.eventId))));
  });

  // Freeze the database expression only; production never accepts a clock override.
  for (const delta of [-1, 0]) {
    await check(`M604 native content admission at day30 delta${delta} covers Save, Publish, autosave and reservation`, async () => {
      for (const operation of ['save', 'publish', 'autosave', 'reserve']) {
        const workingCopy = ['autosave', 'reserve'].includes(operation);
        const raw = workingCopy ? copy() : event();
        raw.lifecycle.enrolledAt = new Date(Date.now() - DAY_MS);
        const model = workingCopy ? DraftRecovery : Event;
        await model.collection.insertOne(raw);
        const fixed = new Date(raw.lifecycle.enrolledAt.getTime() + 30 * DAY_MS + delta);
        function replace(value) {
          if (value === '$$NOW') return { $literal: fixed };
          if (!value || typeof value !== 'object' || value instanceof Date || value._bsontype) return value;
          if (Array.isArray(value)) return value.map(replace);
          return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, replace(child)]));
        }
        const native = model.collection.findOneAndUpdate;
        model.collection.findOneAndUpdate = function (filter, update, options) {
          return native.call(this, replace(filter), update, options);
        };
        try {
          const run = operation === 'save' ? () => events.updateOwnedEvent(String(raw._id), owner.id, { title: 'Native edit' }, eventVersion.contentTag(raw))
            : operation === 'publish' ? () => events.publishOwnedEvent(String(raw._id), owner.id, eventVersion.contentTag(raw))
              : operation === 'autosave' ? () => recovery.update(raw._id, owner.id, { fields, expectedContentTag: copyVersion.contentTag(raw) })
                : () => reserve(copyVersion.dto(raw));
          if (delta === -1) await run();
          else await assert.rejects(run(), { statusCode: 409 });
        } finally { model.collection.findOneAndUpdate = native; }
      }
    });
  }

  await check('M604 unmodified database time rejects delayed Save, Publish and autosave across day30', async () => {
    for (const operation of ['save', 'publish', 'autosave']) {
      const raw = operation === 'autosave' ? copy() : event();
      raw.lifecycle.enrolledAt = new Date(Date.now() - 30 * DAY_MS + 450);
      const model = operation === 'autosave' ? DraftRecovery : Event;
      await model.collection.insertOne(raw);
      const native = model.collection.findOneAndUpdate;
      model.collection.findOneAndUpdate = async function (...args) {
        await new Promise(resolve => setTimeout(resolve, 650));
        return native.apply(this, args);
      };
      try {
        const run = operation === 'save' ? () => events.updateOwnedEvent(String(raw._id), owner.id, { title: 'Late' }, eventVersion.contentTag(raw))
          : operation === 'publish' ? () => events.publishOwnedEvent(String(raw._id), owner.id, eventVersion.contentTag(raw))
            : () => recovery.update(raw._id, owner.id, { fields, expectedContentTag: copyVersion.contentTag(raw) });
        await assert.rejects(run(), { statusCode: 409 });
        const after = operation === 'autosave' ? await readCopy(raw._id) : await readEvent(raw._id);
        assert.ok(BSON.serialize(after).equals(BSON.serialize(raw)));
      } finally { model.collection.findOneAndUpdate = native; }
    }
  });

  await check('M604 pending intent pauses new execution after expiry while committed acknowledgement still reconciles', async () => {
    const first = (await recovery.open(owner.id, { workspaceKey: randomUUID() })).data;
    const reserved = await reserve(first);
    await DraftRecovery.collection.updateOne({ _id: first.id }, { $set: { 'lifecycle.enrolledAt': new Date(Date.now() - 31 * DAY_MS) } });
    const raw = await readCopy(first.id);
    await assert.rejects(saves.execute(first.id, owner.id, { ...command(reserved), expectedContentTag: copyVersion.contentTag(raw) }), { code: 'LIFECYCLE_EXPIRED' });
    assert.equal(await readEvent(raw.eventId), null);
    assert.equal((await saves.reconcile(first.id, owner.id, { intentId: reserved.recovery.saveIntent.id,
      expectedContentTag: copyVersion.contentTag(raw) })).state, 'reserved');
    // Synthetic committed Event with the immutable intent fields, followed by receipt-only reconciliation.
    await events.createReservedEvent({ ...fields, owner: owner.id }, String(raw.eventId), { lifecycle: raw.lifecycle, entitlementProtection: raw.entitlementProtection });
    const before = BSON.serialize(await readEvent(raw.eventId));
    const acknowledged = await saves.reconcile(first.id, owner.id, { intentId: reserved.recovery.saveIntent.id,
      expectedContentTag: copyVersion.contentTag(raw) });
    assert.equal(acknowledged.state, 'saved');
    assert.ok(before.equals(BSON.serialize(await readEvent(raw.eventId))));
  });

  await check('M604 alternate copy cannot bypass expired Event and stale entitlement CAS cannot overwrite protection', async () => {
    const raw = event(); await Event.collection.insertOne(raw);
    const existing = (await recovery.open(owner.id, { eventId: String(raw._id) })).data;
    await assert.rejects(recovery.update(existing.id, owner.id, { fields, expectedContentTag: existing.contentTag }), { code: 'LIFECYCLE_EXPIRED' });
    const tag = eventVersion.contentTag(raw);
    await Event.collection.updateOne({ _id: raw._id }, { $set: { entitlementProtection: {
      version: 1, state: 'paid-protected', source: 'stage6-entitlement-v1', verifiedAt: new Date() } } });
    await assert.rejects(events.updateOwnedEvent(String(raw._id), owner.id, { title: 'Stale' }, tag), { statusCode: 409 });
    const current = await readEvent(raw._id);
    const saved = await events.updateOwnedEvent(String(raw._id), owner.id, { title: 'Paid permitted' }, eventVersion.contentTag(current));
    assert.equal(saved.title, 'Paid permitted');
    assert.equal((await readEvent(raw._id)).entitlementProtection.state, 'paid-protected');
  });

  await check('M604 delayed Save loses to explicit Recover across the deadline without overwriting content', async () => {
    const raw = event();
    raw.lifecycle.enrolledAt = new Date(Date.now() - 30 * DAY_MS + 600);
    await Event.collection.insertOne(raw);
    const native = Event.collection.findOneAndUpdate;
    let entered;
    const started = new Promise(resolve => { entered = resolve; });
    Event.collection.findOneAndUpdate = async function (filter, update, options) {
      if (update.$set?.title === 'Delayed Save') {
        entered();
        await new Promise(resolve => setTimeout(resolve, 1100));
      }
      return native.call(this, filter, update, options);
    };
    try {
      const saving = events.updateOwnedEvent(String(raw._id), owner.id, { title: 'Delayed Save' }, eventVersion.contentTag(raw));
      const rejected = assert.rejects(saving, { statusCode: 409 });
      await started;
      await new Promise(resolve => setTimeout(resolve, 750));
      const recovered = await lifecycle.recoverEvent(String(raw._id), owner.id, { expectedContentTag: eventVersion.contentTag(raw) });
      await rejected;
      assert.equal(recovered.data.title, raw.title);
      assert.equal((await readEvent(raw._id)).writeRevision.toString(), '1');
    } finally { Event.collection.findOneAndUpdate = native; }
  });

  await check('M604 exact guarded metadata rejects a protection change between read and native Save', async () => {
    const raw = event(); raw.lifecycle.enrolledAt = new Date(Date.now() - DAY_MS);
    await Event.collection.insertOne(raw);
    const native = Event.collection.findOneAndUpdate;
    Event.collection.findOneAndUpdate = async function (...args) {
      await Event.collection.updateOne({ _id: raw._id }, { $set: { entitlementProtection: {
        version: 1, state: 'paid-protected', source: 'stage6-entitlement-v1', verifiedAt: new Date() } } });
      return native.apply(this, args);
    };
    try {
      await assert.rejects(events.updateOwnedEvent(String(raw._id), owner.id, { title: 'Must not replace protection' }, eventVersion.contentTag(raw)), { statusCode: 409 });
      const current = await readEvent(raw._id);
      assert.equal(current.entitlementProtection.state, 'paid-protected');
      assert.equal(current.title, raw.title);
    } finally { Event.collection.findOneAndUpdate = native; }
  });

  await check('M604 interrupted first-create continuation cannot cross day30 without a fresh native claim', async () => {
    const raw = copy();
    raw.lifecycle.enrolledAt = new Date(Date.now() - 30 * DAY_MS + 500);
    await DraftRecovery.collection.insertOne(raw);
    const reserved = await reserve(copyVersion.dto(raw));
    const current = await readCopy(raw._id);
    const attempted = await copyRepository.saveState(current, owner.id, {
      saveIntent: { ...current.saveIntent, state: 'attempted', attemptedAt: new Date() } }, true);
    const before = BSON.serialize(attempted);
    const native = DraftRecovery.collection.findOneAndUpdate;
    DraftRecovery.collection.findOneAndUpdate = async function (...args) {
      await new Promise(resolve => setTimeout(resolve, 650));
      return native.apply(this, args);
    };
    try {
      await assert.rejects(saves.execute(raw._id, owner.id, { ...command(reserved),
        expectedContentTag: copyVersion.contentTag(attempted), continueFirstCreate: true }), { statusCode: 409 });
      assert.equal(await readEvent(raw.eventId), null);
      assert.ok(before.equals(BSON.serialize(await readCopy(raw._id))));
    } finally { DraftRecovery.collection.findOneAndUpdate = native; }
  });
};
