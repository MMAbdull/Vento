const assert = require('node:assert/strict');
const { test } = require('node:test');
const { ObjectId, Long, BSON } = require('mongoose').mongo;
const Event = require('../models/Event');
const DraftRecovery = require('../models/DraftRecovery');
const events = require('../utils/eventVersion');
const copies = require('../utils/draftRecoveryVersion');
const { DAY_MS, INACTIVITY_MS, RECOVERY_MS, canonicalLifecycle,
  evaluateDraftLifecycle, recoveredLifecycle } = require('../utils/draftLifecycle');
const { PREPAYMENT_POLICY } = require('../services/invitationEntitlements');
const { EventCollectionDouble, clone } = require('../testSupport/eventCollection');

const owner = new ObjectId('111111111111111111111111');
const eventId = new ObjectId('222222222222222222222222');
const enrolledAt = new Date('2026-12-01T00:00:00Z');
const fields = { eventType: 'birthday', title: 'Compatibility', date: new Date('2027-01-01T00:00:00Z'),
  time: '18:00', venue: 'Hall', message: '', language: 'en', theme: 'classic-rose' };
const lifecycle = () => ({ version: 1, enrolledAt: new Date(enrolledAt) });
const protection = () => ({ version: 1, state: 'verified-unpaid', source: PREPAYMENT_POLICY, verifiedAt: new Date(enrolledAt) });
function event(extra = {}) {
  return { _id: eventId, owner, ...fields, status: 'draft', writeRevision: Long.ZERO, contentModelVersion: 2,
    publishedSnapshot: null, createdAt: new Date(enrolledAt), updatedAt: new Date(enrolledAt),
    draftSavedAt: new Date(enrolledAt), ...extra };
}
function copy(extra = {}) {
  const scopeKey = 'new:12345678-1234-4234-8234-123456789abc';
  return { _id: copies.identity(String(owner), scopeKey), owner, scopeKey, scopeKind: 'new', eventId,
    schemaVersion: 1, fields: { ...fields, date: '2027-01-01' }, manualBaseline: null, writeRevision: Long.ZERO,
    createdAt: new Date(enrolledAt), updatedAt: new Date(enrolledAt), lastMeaningfulActivityAt: null,
    saveIntent: null, ...extra };
}
const context = offset => ({ protectionDecision: 'verified-unpaid', now: new Date(enrolledAt.getTime() + offset) });

for (const [offset, state] of [[INACTIVITY_MS - 1, 'active'], [INACTIVITY_MS, 'expired-recoverable'],
  [INACTIVITY_MS + 1, 'expired-recoverable'], [INACTIVITY_MS + RECOVERY_MS - 1, 'expired-recoverable'],
  [INACTIVITY_MS + RECOVERY_MS, 'recovery-closed'], [INACTIVITY_MS + RECOVERY_MS + 1, 'recovery-closed']]) {
  test(`exact UTC boundary ${offset} milliseconds is ${state}`, () => {
    for (const record of [event({ lifecycle: lifecycle() }), copy({ lifecycle: lifecycle() })]) {
      const result = evaluateDraftLifecycle(record, context(offset));
      assert.equal(result.state, state);
      assert.equal(result.expiresAt.getTime(), enrolledAt.getTime() + 30 * DAY_MS);
      assert.equal(result.recoveryUntil.getTime(), enrolledAt.getTime() + 37 * DAY_MS);
    }
  });
}

test('recovery returns metadata-only proposed changes, restarting from accepted server time', () => {
  for (const record of [event({ lifecycle: lifecycle() }), copy({ lifecycle: lifecycle() })]) {
    const before = BSON.serialize(record);
    const recovered = recoveredLifecycle(record, context(31 * DAY_MS));
    assert.deepEqual(Object.keys(recovered), Object.hasOwn(record, 'scopeKind')
      ? ['lifecycle', 'lastMeaningfulActivityAt'] : ['lifecycle']);
    const state = evaluateDraftLifecycle({ ...record, ...recovered }, context(31 * DAY_MS));
    assert.equal(state.state, 'active');
    assert.equal(state.expiresAt.getTime(), enrolledAt.getTime() + 61 * DAY_MS);
    assert.ok(BSON.serialize(record).equals(before));
    recoveredLifecycle({ ...record, ...recovered }, context(61 * DAY_MS));
    assert.throws(() => recoveredLifecycle(record, context(INACTIVITY_MS - 1)));
    assert.throws(() => recoveredLifecycle(record, context(37 * DAY_MS)));
  }
});

test('only acknowledged activity advances the selected authority clock', () => {
  const later = new Date(enrolledAt.getTime() + DAY_MS);
  const records = [event({ lifecycle: { ...lifecycle(), lastMeaningfulActivityAt: later } }),
    copy({ lifecycle: lifecycle(), lastMeaningfulActivityAt: later })];
  for (const record of records) {
    assert.equal(evaluateDraftLifecycle(record, context(30 * DAY_MS)).state, 'active');
    assert.equal(evaluateDraftLifecycle(record, context(31 * DAY_MS)).state, 'expired-recoverable');
  }
  const passive = event({ lifecycle: lifecycle(), updatedAt: later, draftSavedAt: later,
    lastActivityAt: later, lastMeaningfulActivityAt: later, authenticatedAt: later });
  assert.equal(evaluateDraftLifecycle(passive, context(30 * DAY_MS)).state, 'expired-recoverable');
});

test('published status and retained snapshot protect private progress independently of payment', () => {
  for (const record of [event({ status: 'published' }), event({ publishedSnapshot: { fields } }),
    event({ status: 'unpublished', publishedSnapshot: { fields } })]) {
    assert.equal(evaluateDraftLifecycle(record, context(100 * DAY_MS)).state, 'protected');
  }
  assert.equal(evaluateDraftLifecycle(event(), { ...context(100 * DAY_MS), protectionDecision: 'protected' }).state, 'protected');
  assert.equal(evaluateDraftLifecycle(event({ lifecycle: lifecycle(), slug: 'old-link' }), context(30 * DAY_MS)).state, 'expired-recoverable');
});

test('unknown/legacy records stay exempt without fallback enrollment or account activity', () => {
  assert.equal(evaluateDraftLifecycle(event(), context(100 * DAY_MS)).state, 'exempt-unknown');
  assert.equal(evaluateDraftLifecycle(event({ lifecycle: lifecycle() }),
    { ...context(100 * DAY_MS), protectionDecision: 'unknown' }).state, 'exempt-unknown');
  assert.throws(() => recoveredLifecycle(event(), context(31 * DAY_MS)));
});

test('invalid lifecycle metadata, future clocks, deleted status and overflow are unavailable', () => {
  for (const value of [null, {}, { ...lifecycle(), version: '1' }, { ...lifecycle(), version: 2 },
    { ...lifecycle(), enrolledAt: enrolledAt.toISOString() }, { ...lifecycle(), enrolledAt: new Date('invalid') },
    { ...lifecycle(), paid: true }, { ...lifecycle(), lastMeaningfulActivityAt: new Date(enrolledAt.getTime() - 1) }]) {
    assert.throws(() => canonicalLifecycle(value));
    assert.equal(evaluateDraftLifecycle(event({ lifecycle: value }), context(DAY_MS)).state, 'unavailable');
  }
  assert.equal(evaluateDraftLifecycle(event({ lifecycle: lifecycle() }), context(-1)).state, 'unavailable');
  assert.equal(evaluateDraftLifecycle(event({ status: 'deleted' }), context(DAY_MS)).state, 'unavailable');
  assert.equal(evaluateDraftLifecycle(event({ lifecycle: { version: 1, enrolledAt: new Date(8640000000000000) } }),
    { protectionDecision: 'verified-unpaid', now: new Date(8640000000000000) }).state, 'unavailable');
  assert.equal(evaluateDraftLifecycle(event(), { ...context(0), now: 'today' }).state, 'unavailable');
  assert.equal(evaluateDraftLifecycle(event(), { ...context(0), protectionDecision: 'paid' }).state, 'unavailable');
  assert.equal(evaluateDraftLifecycle(copy({ lifecycle: lifecycle(), lastMeaningfulActivityAt: 'today' }), context(DAY_MS)).state, 'unavailable');
  assert.throws(() => canonicalLifecycle({ ...lifecycle(), lastMeaningfulActivityAt: null }, { workingCopy: true }));
});

test('fixed elapsed days are independent of timezone and leap-day calendar transitions', () => {
  for (const date of ['2028-02-29T23:30:00+03:00', '2027-03-13T12:00:00-05:00']) {
    const start = new Date(date);
    const state = evaluateDraftLifecycle(event({ lifecycle: { version: 1, enrolledAt: start } }),
      { protectionDecision: 'verified-unpaid', now: new Date(start.getTime() + 30 * DAY_MS) });
    assert.equal(state.state, 'expired-recoverable');
    assert.equal(state.expiresAt.getTime() - start.getTime(), 2592000000);
  }
});

test('legacy Event and recovery tags remain byte-identical to committed M5 golden values', () => {
  assert.equal(events.contentTag(event()), 'v2:222222222222222222222222:0:a995a405be1018ff8be0984a5c371edc40a685b9ac0c4f8a7ce5492b8458cbf2');
  assert.equal(copies.contentTag(copy()), 'dr1:18ab0a2d16a61b79a8a55b89ea248d560ee74599b257f3ecbcd206e6539aead2:0:24711b9feae44071de28d197903fb890dda916cd7255b9900ad8e03881c75826');
  events.checkTag(event(), events.contentTag(event()));
  copies.checkTag(copy(), copies.contentTag(copy()));
});

test('pre-M6 durable intent baselines and immutable payload binding remain valid', () => {
  const raw = copy();
  const intentVersion = require('../utils/draftSaveIntent');
  const eventTag = 'v2:222222222222222222222222:0:a995a405be1018ff8be0984a5c371edc40a685b9ac0c4f8a7ce5492b8458cbf2';
  raw.manualBaseline = { contentTag: eventTag, fields: { ...raw.fields } };
  const reservationTag = copies.contentTag(raw);
  const requestId = '12345678-1234-4234-8234-123456789abc';
  raw.saveIntent = { id: intentVersion.identity(raw._id, requestId, reservationTag), requestId, reservationTag,
    kind: 'update', eventId, expectedEventTag: eventTag, expectedRevision: '0', baseline: raw.manualBaseline,
    fields: { ...raw.fields }, contentHash: intentVersion.contentHash(raw.fields), state: 'reserved',
    createdAt: new Date(enrolledAt), attemptedAt: null };
  const before = BSON.serialize(raw);
  copies.assertRecord(raw);
  const dto = copies.dto(raw);
  assert.equal(dto.saveIntent.expectedEventTag, eventTag);
  assert.equal(dto.saveIntent.id, raw.saveIntent.id);
  events.checkTag(event(), dto.manualBaseline.contentTag);
  assert.ok(BSON.serialize(raw).equals(before));
});

test('new metadata has deterministic encoding, distinct tags and no effect on ordinary DTO fields', () => {
  for (const [make, version] of [[event, events], [copy, copies]]) {
    const original = make();
    const tagged = make({ lifecycle: lifecycle(), entitlementProtection: protection() });
    const reordered = make({ entitlementProtection: { verifiedAt: enrolledAt, source: PREPAYMENT_POLICY,
      state: 'verified-unpaid', version: 1 }, lifecycle: { enrolledAt, version: 1 } });
    assert.equal(version.contentTag(tagged), version.contentTag(reordered));
    assert.notEqual(version.contentTag(original), version.contentTag(tagged));
    assert.notEqual(version.contentTag(tagged), version.contentTag(make({ lifecycle: lifecycle() })));
    assert.notEqual(version.contentTag(tagged), version.contentTag(make({ lifecycle: lifecycle(),
      entitlementProtection: { ...protection(), source: 'stage6-entitlement-v1', state: 'paid-protected' } })));
    const dto = version === events ? version.eventDTO(tagged) : version.dto(tagged);
    assert.equal(dto.lifecycle, undefined);
    assert.equal(dto.entitlementProtection, undefined);
    assert.equal(dto.title ?? dto.fields.title, 'Compatibility');
  }
});

test('guards preserve raw BSON metadata order and reject changes against old expected snapshots', async () => {
  for (const [make, version] of [[event, events], [copy, copies]]) {
    const raw = make({ lifecycle: { enrolledAt, version: 1 }, entitlementProtection: protection() });
    const predicate = version.conditionalFilter(raw, owner);
    const guarded = predicate.$and.find(item => item.$expr?.$and[0].$eq[0].$type === '$lifecycle');
    assert.deepEqual(Object.keys(guarded.$expr.$and[1].$eq[1].$literal), ['enrolledAt', 'version']);
    const collection = new EventCollectionDouble([raw]);
    const changed = make({ ...raw, lifecycle: { ...lifecycle(), enrolledAt: new Date(enrolledAt.getTime() + 1) } });
    collection.rows[0] = changed;
    assert.equal(await collection.findOneAndUpdate(predicate, { $inc: { writeRevision: Long.ONE } }), null);
    collection.rows[0] = make({ ...raw, entitlementProtection: {
      ...protection(), source: 'stage6-entitlement-v1', state: 'paid-protected',
    } });
    assert.equal(await collection.findOneAndUpdate(predicate, { $inc: { writeRevision: Long.ONE } }), null);
    const legacyPredicate = version.conditionalFilter(make(), owner);
    assert.ok(legacyPredicate.$and.some(item => item.lifecycle?.$exists === false));
    assert.ok(legacyPredicate.$and.some(item => item.entitlementProtection?.$exists === false));
  }
});

test('raw version validators fail closed for null, forged and malformed metadata', () => {
  for (const [make, version] of [[event, events], [copy, copies]]) {
    for (const extra of [{ lifecycle: null }, { entitlementProtection: null },
      { entitlementProtection: { ...protection(), state: 'paid-protected' } },
      { lifecycle: { ...lifecycle(), enrolledAt: '2026-12-01' } }]) {
      assert.throws(() => version.contentTag(make(extra)), error => error.statusCode === 503);
      assert.throws(() => version.conditionalFilter(make(extra), owner), error => error.statusCode === 503);
    }
  }
});

test('model metadata is optional, strictly validated and adds no defaults or indexes', async () => {
  for (const [Model, make] of [[Event, event], [DraftRecovery, copy]]) {
    await new Model(make()).validate();
    const doc = new Model(make()).toObject();
    assert.equal(Object.hasOwn(doc, 'lifecycle'), false);
    assert.equal(Object.hasOwn(doc, 'entitlementProtection'), false);
    await new Model(make({ lifecycle: lifecycle(), entitlementProtection: protection() })).validate();
    for (const extra of [{ lifecycle: null }, { lifecycle: { ...lifecycle(), version: '1' } },
      { entitlementProtection: { ...protection(), verifiedAt: enrolledAt.toISOString() } },
      { entitlementProtection: { ...protection(), paid: true } }]) {
      await assert.rejects(new Model(make(extra)).validate());
    }
    assert.equal(Model.schema.path('lifecycle').options.index, undefined);
    assert.equal(Model.schema.path('entitlementProtection').options.index, undefined);
  }
});

test('fresh creation enrolls while private Save and explicit Publish preserve the established lifecycle', async () => {
  const service = require('../services/eventService');
  const names = ['insertOne', 'findOne', 'findOneAndUpdate'];
  const previous = Object.fromEntries(names.map(name => [name, Event.collection[name]]));
  const collection = new EventCollectionDouble();
  try {
    for (const name of names) Event.collection[name] = collection[name].bind(collection);
    const created = await service.createEvent({ ...fields, owner: String(owner) });
    assert.ok(collection.rows[0].lifecycle.enrolledAt instanceof Date);
    assert.equal(collection.rows[0].entitlementProtection.state, 'verified-unpaid');
    collection.rows[0].lifecycle = lifecycle();
    collection.rows[0].entitlementProtection = protection();
    const raw = clone(collection.rows[0]);
    const saved = await service.updateOwnedEvent(created._id, String(owner), { title: 'Private saved' }, events.contentTag(raw));
    assert.equal(saved.title, 'Private saved');
    assert.equal(collection.rows[0].publishedSnapshot, null);
    assert.deepEqual(collection.rows[0].lifecycle, raw.lifecycle);
    const published = await service.publishOwnedEvent(created._id, String(owner), saved.contentTag);
    assert.equal(published.status, 'published');
    assert.equal(collection.rows[0].publishedSnapshot.fields.title, 'Private saved');
    assert.deepEqual(collection.rows[0].entitlementProtection, raw.entitlementProtection);
    const publicDto = events.eventDTO(collection.rows[0], false);
    assert.equal(Object.hasOwn(publicDto, 'lifecycle'), false);
    assert.equal(Object.hasOwn(publicDto, 'entitlementProtection'), false);
    assert.equal(publicDto.slug, published.slug);
    // Includes no live MongoDB calls: every persistence primitive is an in-memory double.
  } finally {
    for (const name of names) Event.collection[name] = previous[name];
  }
});
