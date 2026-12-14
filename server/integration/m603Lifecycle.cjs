// Opt-in, separately authorized native M6-03 verification. No dotenv or cleanup.
const assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { approvedUri } = require('./m4Guard.cjs');
const stageFinal = process.argv.includes('--m7');
const finalVerification = stageFinal || process.argv.includes('--m606');
const customer = process.argv.includes('--m605');
const integration = finalVerification || customer || process.argv.includes('--m604');
const uri = approvedUri(process.env[stageFinal ? 'VENTO_M7_TEST_URI' : finalVerification ? 'VENTO_M606_TEST_URI' : customer ? 'VENTO_M605_TEST_URI' : integration ? 'VENTO_M604_TEST_URI' : 'VENTO_M603_TEST_URI']);
assert.match(uri, stageFinal ? /^mongodb:\/\/127\.0\.0\.1:37147\/vento_m4_m7_20261214_[a-f0-9]+$/
  : finalVerification ? /^mongodb:\/\/127\.0\.0\.1:37147\/vento_m4_m606_20261213_[a-f0-9]+$/
  : customer ? /^mongodb:\/\/127\.0\.0\.1:37147\/vento_m4_m605_20261213_[a-f0-9]+$/
  : integration ? /^mongodb:\/\/127\.0\.0\.1:37147\/vento_m4_m604_20261213_[a-f0-9]+$/
  : /^mongodb:\/\/127\.0\.0\.1:37147\/vento_m4_m603_20261213_[a-f0-9]+$/);
const mongoose = require('mongoose');
const { ObjectId, Long, BSON } = mongoose.mongo;
const Event = require('../models/Event');
const DraftRecovery = require('../models/DraftRecovery');
const events = require('../utils/eventVersion');
const copies = require('../utils/draftRecoveryVersion');
const lifecycle = require('../services/draftLifecycleService');
const repository = require('../repositories/draftLifecycleRepository');
const { DAY_MS } = require('../utils/draftLifecycle');
const { createApp } = require('../app');
let server, db, address, owner;
const results = [];
const origin = 'http://127.0.0.1:38156';
const fields = { eventType: 'birthday', title: 'M603 synthetic lifecycle', date: new Date('2027-01-01'),
  time: '18:00', venue: 'Synthetic', message: '', language: 'en', theme: 'classic-rose' };
const readEvent = id => Event.collection.findOne({ _id: id }, { promoteLongs: false });
const readCopy = id => DraftRecovery.collection.findOne({ _id: id }, { promoteLongs: false });

async function check(name, operation) {
  await operation();
  results.push({ name, status: 'PASS' });
  console.log(`PASS ${results.length} ${name}`);
}
function event(overrides = {}) {
  const enrolledAt = new Date(Date.now() - 31 * DAY_MS);
  return { _id: new ObjectId(), owner: new ObjectId(owner.id), ...fields, status: 'draft',
    contentModelVersion: 2, publishedSnapshot: null, writeRevision: Long.ZERO,
    createdAt: enrolledAt, updatedAt: enrolledAt, draftSavedAt: enrolledAt,
    lifecycle: { version: 1, enrolledAt }, entitlementProtection: { version: 1, state: 'verified-unpaid',
      source: 'prepayment-creation-v1', verifiedAt: enrolledAt }, ...overrides };
}
function copy() {
  const base = event(); const scopeKey = `new:${randomUUID()}`;
  return { _id: copies.identity(owner.id, scopeKey), owner: base.owner, eventId: base._id, scopeKey,
    scopeKind: 'new', schemaVersion: 1, fields: { ...fields, date: '2027-01-01' },
    manualBaseline: null, saveIntent: null, lastMeaningfulActivityAt: null, writeRevision: Long.ZERO,
    createdAt: base.createdAt, updatedAt: base.updatedAt, lifecycle: base.lifecycle,
    entitlementProtection: base.entitlementProtection };
}
function unaffected(raw, workingCopy = false) {
  const result = BSON.deserialize(BSON.serialize(raw), { promoteLongs: false });
  delete result.writeRevision;
  if (workingCopy) delete result.lastMeaningfulActivityAt;
  else delete result.lifecycle.lastMeaningfulActivityAt;
  return BSON.serialize(result);
}
function agent() {
  const cookies = new Map();
  return { csrf: '', id: '', async request(endpoint, method = 'GET', body, headers = {}) {
    const response = await fetch(address + endpoint, { method, headers: { Origin: origin,
      Cookie: [...cookies].map(([key, value]) => `${key}=${value}`).join('; '),
      ...(method === 'GET' ? {} : { 'Content-Type': 'application/json', 'X-CSRF-Token': this.csrf }), ...headers },
    ...(method === 'GET' ? {} : { body: JSON.stringify(body ?? {}) }) });
    for (const cookie of response.headers.getSetCookie()) {
      const pair = cookie.split(';')[0]; const at = pair.indexOf('='); cookies.set(pair.slice(0, at), pair.slice(at + 1));
    }
    const data = await response.json();
    if (data.csrfToken) this.csrf = data.csrfToken;
    return { status: response.status, data };
  }, async register(email) {
    await this.request('/api/auth/csrf');
    const response = await this.request('/api/auth/register', 'POST', {
      name: 'Synthetic M603', email, password: randomBytes(24).toString('hex'),
    });
    assert.equal(response.status, 201); this.id = response.data.user.id;
  } };
}

async function main() {
  await mongoose.connect(uri, { autoIndex: false, autoCreate: false, serverSelectionTimeoutMS: 2000 });
  db = mongoose.connection.db;
  const config = await db.admin().command({ getCmdLineOpts: 1 });
  assert.equal(config.parsed.net.bindIp, '127.0.0.1');
  assert.equal(config.parsed.net.port, 37147);
  assert.equal((await db.admin().command({ getParameter: 1, ttlMonitorEnabled: 1 })).ttlMonitorEnabled, false);
  assert.deepEqual(await db.listCollections().toArray(), [], 'Fresh empty synthetic database required');
  const app = createApp({ client: mongoose.connection.getClient(), dbName: db.databaseName,
    secret: randomBytes(48).toString('hex'), origins: [origin], production: false });
  server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  address = `http://127.0.0.1:${server.address().port}`;
  owner = agent(); const other = agent(); const guest = agent();
  await owner.register('m603-owner@example.test'); await other.register('m603-other@example.test');

  await check('native owner Recover increments Long once and preserves every unrelated BSON value', async () => {
    const raw = event(); await Event.collection.insertOne(raw);
    const reply = await owner.request(`/api/events/${raw._id}/recover-draft`, 'POST', { expectedContentTag: events.contentTag(raw) });
    assert.equal(reply.status, 200);
    const saved = await readEvent(raw._id);
    assert.ok(Long.isLong(saved.writeRevision)); assert.equal(saved.writeRevision.toString(), '1');
    assert.ok(unaffected(saved).equals(unaffected(raw)));
    assert.equal(reply.data.data.contentTag, events.contentTag(saved));
    assert.equal(reply.data.lifecycle.state, 'active');
  });

  await check('same-tag Recover requests have exactly one native winner', async () => {
    const raw = event(); await Event.collection.insertOne(raw);
    const endpoint = `/api/events/${raw._id}/recover-draft`; const body = { expectedContentTag: events.contentTag(raw) };
    const replies = await Promise.all([owner.request(endpoint, 'POST', body), owner.request(endpoint, 'POST', body)]);
    assert.deepEqual(replies.map(item => item.status).sort(), [200, 409]);
    assert.equal((await readEvent(raw._id)).writeRevision.toString(), '1');
  });

  await check('native Recover versus activity cannot both apply a shared snapshot', async () => {
    const raw = event(); await Event.collection.insertOne(raw);
    const results = await Promise.all([repository.recoverEvent(raw, owner.id), repository.activityEvent(raw, owner.id)]);
    assert.equal(results.filter(Boolean).length, 1);
    assert.equal((await readEvent(raw._id)).writeRevision.toString(), '1');
  });

  // Test-only transport interception substitutes a fixed BSON Date for $$NOW.
  // MongoDB itself still evaluates the exact predicates and aggregation pipeline.
  // Production always uses $$NOW; live-time rejection is independently tested below.
  for (const [day, delta, admitted] of [[30, -1, false], [30, 0, true], [37, -1, true], [37, 0, false]]) {
    await check(`native exact time predicate day${day} delta${delta}`, async () => {
      for (const isCopy of [false, true]) {
        const raw = isCopy ? copy() : event();
        const model = isCopy ? DraftRecovery : Event;
        await model.collection.insertOne(raw);
        const fixedNow = new Date(raw.lifecycle.enrolledAt.getTime() + day * DAY_MS + delta);
        const nativeWrite = model.collection.findOneAndUpdate;
        function replace(value) {
          if (value === '$$NOW') return { $literal: fixedNow };
          if (!value || typeof value !== 'object' || value instanceof Date || value._bsontype) return value;
          if (Array.isArray(value)) return value.map(replace);
          return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, replace(child)]));
        }
        model.collection.findOneAndUpdate = function (filter, update, options) {
          return nativeWrite.call(this, replace(filter), replace(update), options);
        };
        try {
          const result = await (isCopy ? repository.recoverCopy(raw, owner.id) : repository.recoverEvent(raw, owner.id));
          assert.equal(Boolean(result), admitted);
          if (result) assert.equal((isCopy ? result.lastMeaningfulActivityAt : result.lifecycle.lastMeaningfulActivityAt).getTime(), fixedNow.getTime());
        } finally { model.collection.findOneAndUpdate = nativeWrite; }
      }
    });
  }

  await check('real $$NOW rejects service reads delayed across recovery and activity deadlines', async () => {
    for (const [mode, days] of [['recover', 37], ['activity', 30]]) {
      const raw = event({ lifecycle: { version: 1, enrolledAt: new Date(Date.now() - days * DAY_MS + 500) } });
      await Event.collection.insertOne(raw);
      const nativeWrite = Event.collection.findOneAndUpdate;
      Event.collection.findOneAndUpdate = async function (...args) {
        await new Promise(resolve => setTimeout(resolve, 750));
        return nativeWrite.apply(this, args);
      };
      try {
        const operation = mode === 'recover' ? lifecycle.recoverEvent : lifecycle.activityEvent;
        await assert.rejects(operation(String(raw._id), owner.id, { expectedContentTag: events.contentTag(raw) }),
          { code: 'LIFECYCLE_CONFLICT' });
        assert.equal((await readEvent(raw._id)).writeRevision.toString(), '0');
      } finally { Event.collection.findOneAndUpdate = nativeWrite; }
    }
  });

  await check('working-copy Recover keeps reserved identity/content and ignores a later Event clock', async () => {
    const raw = copy(); await DraftRecovery.collection.insertOne(raw);
    const body = { expectedContentTag: copies.contentTag(raw) };
    const endpoint = `/api/draft-recovery/${raw._id}/recover-draft`;
    assert.equal((await owner.request(endpoint, 'POST', body)).status, 200);
    const result = await readCopy(raw._id);
    assert.ok(unaffected(result, true).equals(unaffected(raw, true)));
    await Event.collection.insertOne(event({ _id: raw.eventId }));
    const stale = await owner.request(endpoint, 'POST', { expectedContentTag: copies.contentTag(result) });
    assert.equal(stale.status, 409); assert.equal(stale.data.code, 'LIFECYCLE_AUTHORITY_CHANGED');
    assert.equal((await owner.request(`/api/draft-recovery/${raw._id}`)).data.lifecycle.authority, 'event');
  });

  await check('Event activity uses database time, is throttled, and never saves private/public fields', async () => {
    const raw = event({ lifecycle: { version: 1, enrolledAt: new Date(Date.now() - DAY_MS) } });
    await Event.collection.insertOne(raw);
    const endpoint = `/api/events/${raw._id}/activity`;
    const first = await owner.request(endpoint, 'POST', { expectedContentTag: events.contentTag(raw) });
    assert.equal(first.status, 200);
    const result = await readEvent(raw._id);
    assert.ok(unaffected(result).equals(unaffected(raw)));
    assert.equal((await owner.request(endpoint, 'POST', { expectedContentTag: first.data.data.contentTag })).status, 200);
    assert.equal((await readEvent(raw._id)).writeRevision.toString(), '1');
  });

  await check('owner/security/precondition/lost-response verification remain isolated', async () => {
    const raw = event(); await Event.collection.insertOne(raw);
    const endpoint = `/api/events/${raw._id}/recover-draft`; const body = { expectedContentTag: events.contentTag(raw) };
    assert.equal((await guest.request(endpoint, 'POST', body)).status, 401);
    assert.equal((await other.request(endpoint, 'POST', body)).status, 404);
    assert.equal((await owner.request(endpoint, 'POST', body, { 'X-CSRF-Token': 'wrong' })).status, 403);
    assert.equal((await owner.request(endpoint, 'POST', { ...body, now: new Date().toISOString() })).status, 400);
    assert.equal((await owner.request(endpoint, 'POST', {})).status, 428);
    assert.equal((await owner.request(endpoint, 'POST', { expectedContentTag: 'bad' })).status, 400);
    const normalJson = app.response.json;
    let drop = true;
    app.response.json = function (data) {
      if (drop && this.req.originalUrl === endpoint && this.req.method === 'POST' && this.statusCode === 200) {
        drop = false; this.req.socket.destroy(); return this;
      }
      return normalJson.call(this, data);
    };
    try { await assert.rejects(owner.request(endpoint, 'POST', body)); }
    finally { app.response.json = normalJson; }
    const verified = await owner.request(`/api/events/${raw._id}`);
    assert.equal(verified.data.lifecycle.state, 'active');
    assert.equal(verified.data.data.writeRevision, '1');
    assert.equal((await owner.request(endpoint, 'POST', body)).status, 409);
  });

  await check('native legacy missing revision and maximum Int64 counters stay safe', async () => {
    const legacy = event(); delete legacy.writeRevision;
    await Event.collection.insertOne(legacy);
    const result = await repository.recoverEvent(legacy, owner.id);
    assert.ok(Long.isLong(result.writeRevision)); assert.equal(result.writeRevision.toString(), '1');
    const exhausted = event({ writeRevision: Long.MAX_VALUE }); await Event.collection.insertOne(exhausted);
    await assert.rejects(repository.recoverEvent(exhausted, owner.id), { statusCode: 503 });
  });

  await check('existing enrolled-copy activity cannot bypass expiry or renew a saved Event', async () => {
    const raw = copy(); await DraftRecovery.collection.insertOne(raw);
    const endpoint = `/api/draft-recovery/${raw._id}/activity`;
    const rejected = await owner.request(endpoint, 'POST', { expectedContentTag: copies.contentTag(raw) });
    assert.equal(rejected.status, 409); assert.equal(rejected.data.code, 'LIFECYCLE_EXPIRED');
    assert.equal((await readCopy(raw._id)).writeRevision.toString(), '0');
    const active = copy(); active.lifecycle.enrolledAt = new Date(Date.now() - DAY_MS);
    await DraftRecovery.collection.insertOne(active);
    const accepted = await owner.request(`/api/draft-recovery/${active._id}/activity`, 'POST', { expectedContentTag: copies.contentTag(active) });
    assert.equal(accepted.status, 200);
    const acknowledged = await readCopy(active._id);
    assert.ok(unaffected(acknowledged, true).equals(unaffected(active, true)));
    const savedEvent = event({ _id: active.eventId }); await Event.collection.insertOne(savedEvent);
    const before = BSON.serialize(await readEvent(active.eventId));
    assert.equal((await owner.request(`/api/draft-recovery/${active._id}/activity`, 'POST', {
      expectedContentTag: copies.contentTag(acknowledged),
    })).status, 409);
    assert.ok(BSON.serialize(await readEvent(active.eventId)).equals(before));
  });

  await check('protected, unknown and corrupted records do not receive recovery writes', async () => {
    for (const state of ['paid', 'published', 'unknown', 'corrupted']) {
      const raw = event();
      if (state === 'paid') raw.entitlementProtection = { ...raw.entitlementProtection,
        state: 'paid-protected', source: 'stage6-entitlement-v1' };
      if (state === 'published') {
        raw.status = 'published'; raw.slug = 'm603-protected-' + raw._id;
        raw.publishedSnapshot = { fields, publishedAt: null, sourceWriteRevision: null };
      }
      if (state === 'unknown') { delete raw.lifecycle; delete raw.entitlementProtection; }
      if (state === 'corrupted') raw.lifecycle = null;
      await Event.collection.insertOne(raw);
      const before = BSON.serialize(await readEvent(raw._id));
      const response = await owner.request(`/api/events/${raw._id}/recover-draft`, 'POST', {
        expectedContentTag: state === 'corrupted' ? 'invalid' : events.contentTag(raw),
      });
      assert.equal(response.status, state === 'corrupted' ? 503 : 409);
      assert.ok(BSON.serialize(await readEvent(raw._id)).equals(before));
    }
  });

  await check('pending durable Save intent survives rejected Event and copy recovery', async () => {
    const raw = copy();
    const enrolledAt = raw.lifecycle.enrolledAt;
    raw.lifecycle.enrolledAt = new Date();
    await DraftRecovery.collection.insertOne(raw);
    const saves = require('../services/draftSaveService');
    await saves.reserve(raw._id, owner.id, { requestId: randomUUID(), fields: { ...fields, date: '2027-01-01' },
      expectedContentTag: copies.contentTag(raw), expectedEventTag: null });
    await DraftRecovery.collection.updateOne({ _id: raw._id }, { $set: { 'lifecycle.enrolledAt': enrolledAt } });
    const pending = await readCopy(raw._id);
    const copyBefore = BSON.serialize(pending);
    assert.equal((await owner.request(`/api/draft-recovery/${raw._id}/recover-draft`, 'POST', {
      expectedContentTag: copies.contentTag(pending),
    })).data.code, 'LIFECYCLE_PENDING_SAVE');
    const savedEvent = event({ _id: raw.eventId }); await Event.collection.insertOne(savedEvent);
    assert.equal((await owner.request(`/api/events/${raw.eventId}/recover-draft`, 'POST', {
      expectedContentTag: events.contentTag(savedEvent),
    })).data.code, 'LIFECYCLE_PENDING_SAVE');
    assert.ok(BSON.serialize(await readCopy(raw._id)).equals(copyBefore));
    assert.ok(BSON.serialize(await readEvent(raw.eventId)).equals(BSON.serialize(savedEvent)));
  });

  if (integration) await require('./m604LifecycleChecks.cjs')({ check, owner, event, copy, readEvent, readCopy });
  if (finalVerification) await require('./m606LifecycleChecks.cjs')({ check, owner, event, copy, readEvent, readCopy });
  const folder = stageFinal ? 'M7_2026-12-14' : finalVerification ? 'M606_2026-12-13' : customer ? 'M605_2026-12-13' : integration ? 'M604_2026-12-13' : 'M603_2026-12-13';
  const directory = path.resolve(__dirname, '../../../Vento-Codex/handoffs/Stage3_Handoffs', folder, db.databaseName);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, 'native-results.json'), JSON.stringify({ database: db.databaseName,
    mongoVersion: (await db.admin().command({ buildInfo: 1 })).version, mongoose: mongoose.version,
    driver: require('mongodb/package.json').version, pass: results.length, results,
    deterministicTimeCasesUseTestOnlyLiteral: true, recordsRetained: true }, null, 2));
  console.log(JSON.stringify({ pass: results.length, fail: 0, database: db.databaseName }));
}

main().catch(error => { console.error('FAIL', error); process.exitCode = 1; }).finally(async () => {
  if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
  await mongoose.disconnect();
});
