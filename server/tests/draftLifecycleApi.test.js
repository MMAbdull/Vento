const assert = require('node:assert/strict');
const { test, beforeEach, afterEach } = require('node:test');
const { once } = require('node:events');
const { randomUUID } = require('node:crypto');
const { ObjectId, Long, BSON } = require('mongoose').mongo;
const Event = require('../models/Event');
const DraftRecovery = require('../models/DraftRecovery');
const lifecycle = require('../services/draftLifecycleService');
const writes = require('../repositories/draftLifecycleRepository');
const eventVersion = require('../utils/eventVersion');
const copyVersion = require('../utils/draftRecoveryVersion');
const { DAY_MS } = require('../utils/draftLifecycle');
const { EventCollectionDouble, matches, clone } = require('../testSupport/eventCollection');
const SessionCollection = require('../testSupport/sessionCollection');
const authRepository = require('../repositories/authRepository');
const { createApp } = require('../app');

const owner = new ObjectId('111111111111111111111111');
const other = new ObjectId('333333333333333333333333');
const id = new ObjectId('222222222222222222222222');
const fields = { eventType: 'birthday', title: 'Lifecycle', date: new Date('2027-01-01'), time: '18:00',
  venue: 'Synthetic hall', message: '', language: 'en', theme: 'classic-rose' };
const origin = 'http://localhost:5173';
let events, copies, databaseNow, server;

const get = (raw, path) => path.split('.').reduce((value, key) => value?.[key], raw);
function expression(value, raw) {
  if (value === '$$NOW') return databaseNow;
  if (typeof value === 'string' && value.startsWith('$')) return get(raw, value.slice(1));
  if (!value || typeof value !== 'object' || value instanceof Date || value._bsontype) return value;
  if (Object.hasOwn(value, '$literal')) return value.$literal;
  if (value.$and) return value.$and.every(item => expression(item, raw));
  if (value.$ifNull) return expression(value.$ifNull[0], raw) ?? expression(value.$ifNull[1], raw);
  if (value.$add) return value.$add.map(item => expression(item, raw)).reduce((a, b) => a.add(b));
  if (value.$type) {
    const item = expression(value.$type, raw);
    if (item === undefined) return 'missing';
    if (item === null) return 'null';
    if (item instanceof Date) return 'date';
    if (Long.isLong(item)) return 'long';
    if (item._bsontype === 'ObjectId') return 'objectId';
    return typeof item === 'number' ? 'int' : typeof item;
  }
  for (const operator of ['$eq', '$gte', '$lt']) {
    if (!value[operator]) continue;
    const [a, b] = value[operator].map(item => expression(item, raw));
    return operator === '$eq' ? (a?.equals ? a.equals(b) : BSON.serialize({ value: a }).equals(BSON.serialize({ value: b })))
      : operator === '$gte' ? a >= b : a < b;
  }
  throw new Error('Unsupported modeled lifecycle expression');
}
function match(raw, filter) {
  return Object.entries(filter).every(([key, value]) => {
    if (key === '$and') return value.every(item => match(raw, item));
    if (key === '$expr') return expression(value, raw);
    if (value && Object.hasOwn(value, '$ne')) return get(raw, key) != null;
    return matches(raw, { [key]: value });
  });
}

// Deterministic pipeline double only; separate native tests establish MongoDB behavior.
class LifecycleCollection extends EventCollectionDouble {
  async findOne(filter) {
    const row = this.rows.find(candidate => match(candidate, filter));
    return row ? clone(row) : null;
  }
  async findOneAndUpdate(filter, update, options) {
    if (!Array.isArray(update)) return super.findOneAndUpdate(filter, update, options);
    this.lastOperation = { filter, update, options };
    const raw = this.rows.find(row => match(row, filter));
    if (!raw) return null;
    const before = clone(raw);
    for (const [path, value] of Object.entries(update[0].$set)) {
      const keys = path.split('.');
      let target = raw;
      for (const key of keys.slice(0, -1)) target = target[key];
      target[keys.at(-1)] = expression(value, before);
    }
    this.writes++;
    return clone(raw);
  }
}

function event(extra = {}) {
  const enrolledAt = new Date(Date.now() - 31 * DAY_MS);
  return { _id: id, owner, ...fields, status: 'draft', writeRevision: Long.ZERO,
    contentModelVersion: 2, publishedSnapshot: null, createdAt: enrolledAt, updatedAt: enrolledAt, draftSavedAt: enrolledAt,
    lifecycle: { version: 1, enrolledAt }, entitlementProtection: { version: 1, state: 'verified-unpaid',
      source: 'prepayment-creation-v1', verifiedAt: enrolledAt }, ...extra };
}
function copy(extra = {}) {
  const raw = event();
  const scopeKey = `new:${randomUUID()}`;
  return { _id: copyVersion.identity(String(owner), scopeKey), owner, eventId: id, scopeKey, scopeKind: 'new',
    schemaVersion: 1, writeRevision: Long.ZERO, fields: { ...fields, date: '2027-01-01' }, manualBaseline: null,
    saveIntent: null, lastMeaningfulActivityAt: null, createdAt: raw.createdAt, updatedAt: raw.updatedAt,
    lifecycle: raw.lifecycle, entitlementProtection: raw.entitlementProtection, ...extra };
}
function preserved(raw) {
  const result = clone(raw);
  delete result.writeRevision;
  if (Object.hasOwn(raw, 'scopeKind')) delete result.lastMeaningfulActivityAt;
  else if (result.lifecycle) delete result.lifecycle.lastMeaningfulActivityAt;
  return BSON.serialize(result);
}

beforeEach(() => {
  databaseNow = new Date();
  events = new LifecycleCollection();
  copies = new LifecycleCollection();
  for (const [model, collection] of [[Event, events], [DraftRecovery, copies]]) {
    for (const name of ['findOne', 'findOneAndUpdate', 'find', 'insertOne']) model.collection[name] = collection[name].bind(collection);
  }
});
afterEach(async () => {
  if (server) {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    server = null;
  }
});

for (const [day, delta, allowed] of [[30, -1, false], [30, 0, true], [37, -1, true], [37, 0, false]]) {
  test(`database Recover boundary day${day}${delta} admits=${allowed} for Event and copy`, async () => {
    for (const workingCopy of [false, true]) {
      const raw = workingCopy ? copy() : event();
      databaseNow = new Date(raw.lifecycle.enrolledAt.getTime() + day * DAY_MS + delta);
      const collection = workingCopy ? copies : events;
      collection.rows.push(clone(raw));
      const result = await (workingCopy ? writes.recoverCopy(raw, String(owner)) : writes.recoverEvent(raw, String(owner)));
      assert.equal(Boolean(result), allowed);
      if (result) assert.equal((workingCopy ? result.lastMeaningfulActivityAt : result.lifecycle.lastMeaningfulActivityAt).getTime(), databaseNow.getTime());
    }
  });
}

test('Event authority supersedes old copy clocks; foreign, missing and duplicate associations fail closed', async () => {
  const raw = copy(); copies.rows.push(raw);
  events.rows.push(event({ lifecycle: { version: 1, enrolledAt: new Date() } }));
  assert.equal((await lifecycle.readCopy(raw._id, String(owner))).lifecycle.authority, 'event');
  await assert.rejects(lifecycle.recoverCopy(raw._id, String(owner), { expectedContentTag: copyVersion.contentTag(raw) }), { code: 'LIFECYCLE_AUTHORITY_CHANGED' });
  events.rows[0].owner = other;
  await assert.rejects(lifecycle.readCopy(raw._id, String(owner)), { statusCode: 404 });
  events.rows = [];
  copies.rows.push(copy());
  await assert.rejects(lifecycle.readCopy(raw._id, String(owner)), { statusCode: 503 });
  copies.rows = [copy({ scopeKind: 'existing', scopeKey: `event:${id}` })];
  copies.rows[0]._id = copyVersion.identity(String(owner), copies.rows[0].scopeKey);
  await assert.rejects(lifecycle.readCopy(copies.rows[0]._id, String(owner)), { statusCode: 503 });
});

test('owner reads are passive and lifecycle stays outside immutable content DTOs', async () => {
  const raw = event(); events.rows.push(raw);
  const before = BSON.serialize(raw);
  const read = await lifecycle.readEvent(String(id), String(owner));
  assert.equal(read.lifecycle.state, 'expired-recoverable');
  assert.equal(read.data.lifecycle, undefined);
  assert.equal(read.data.entitlementProtection, undefined);
  assert.ok(BSON.serialize(raw).equals(before));
  assert.equal(events.writes, 0);
});

test('two Recover requests sharing a tag have one modeled winner; lost reply is read, not replayed', async () => {
  const raw = event(); events.rows.push(raw);
  const body = { expectedContentTag: eventVersion.contentTag(raw) };
  const results = await Promise.allSettled([lifecycle.recoverEvent(String(id), String(owner), body),
    lifecycle.recoverEvent(String(id), String(owner), body)]);
  assert.equal(results.filter(item => item.status === 'fulfilled').length, 1);
  assert.equal(events.writes, 1);
  assert.ok(preserved(events.rows[0]).equals(preserved(raw)));
  assert.equal((await lifecycle.readEvent(String(id), String(owner))).lifecycle.state, 'active');
  await assert.rejects(lifecycle.recoverEvent(String(id), String(owner), body), { statusCode: 409 });
  assert.equal(events.writes, 1);
});

test('database clock rejects a delayed recover after its window and delayed activity at expiration', async () => {
  const raw = event(); events.rows.push(raw);
  databaseNow = new Date(raw.lifecycle.enrolledAt.getTime() + 37 * DAY_MS);
  await assert.rejects(lifecycle.recoverEvent(String(id), String(owner), { expectedContentTag: eventVersion.contentTag(raw) }), { code: 'LIFECYCLE_CONFLICT' });
  const active = event({ lifecycle: { version: 1, enrolledAt: new Date() } });
  events.rows = [active];
  databaseNow = new Date(active.lifecycle.enrolledAt.getTime() + 30 * DAY_MS);
  await assert.rejects(lifecycle.activityEvent(String(id), String(owner), { expectedContentTag: eventVersion.contentTag(active) }), { code: 'LIFECYCLE_CONFLICT' });
  assert.equal(events.writes, 0);
});

test('Event activity is metadata-only, throttled and cannot revive an expired draft', async () => {
  const raw = event({ lifecycle: { version: 1, enrolledAt: new Date(Date.now() - DAY_MS) } });
  events.rows.push(raw);
  const result = await lifecycle.activityEvent(String(id), String(owner), { expectedContentTag: eventVersion.contentTag(raw) });
  assert.ok(preserved(events.rows[0]).equals(preserved(raw)));
  assert.equal(result.data.writeRevision, '1');
  await lifecycle.activityEvent(String(id), String(owner), { expectedContentTag: result.data.contentTag });
  assert.equal(events.writes, 1);
  events.rows = [event()];
  await assert.rejects(lifecycle.activityEvent(String(id), String(owner), { expectedContentTag: eventVersion.contentTag(events.rows[0]) }), { code: 'LIFECYCLE_EXPIRED' });
});

test('existing copy activity contract cannot renew an expired enrolled copy or the saved Event clock', async () => {
  const service = require('../services/draftRecoveryService');
  const raw = copy(); copies.rows = [raw];
  await assert.rejects(service.activity(raw._id, String(owner), { expectedContentTag: copyVersion.contentTag(raw) }),
    { code: 'LIFECYCLE_EXPIRED' });
  const active = copy({ lifecycle: { version: 1, enrolledAt: new Date(Date.now() - DAY_MS) } });
  copies.rows = [active];
  const result = await service.activity(active._id, String(owner), { expectedContentTag: copyVersion.contentTag(active) });
  assert.equal(result.writeRevision, '1');
  events.rows = [event({ _id: active.eventId })];
  const eventBefore = BSON.serialize(events.rows[0]);
  await assert.rejects(service.activity(active._id, String(owner), { expectedContentTag: result.contentTag }, Date.now() + 61000),
    { code: 'LIFECYCLE_EXPIRED' });
  assert.ok(BSON.serialize(events.rows[0]).equals(eventBefore));
});

test('Recover versus activity with a shared expected revision cannot both write', async () => {
  const raw = event(); events.rows.push(raw);
  const outcomes = await Promise.allSettled([writes.recoverEvent(raw, String(owner)), writes.activityEvent(raw, String(owner))]);
  assert.equal(outcomes.filter(item => item.status === 'fulfilled' && item.value).length, 1);
  assert.equal(events.writes, 1);
});

test('copy recovery preserves fields and durable metadata; pending Save blocks explicit recovery', async () => {
  const raw = copy(); copies.rows.push(raw);
  const result = await lifecycle.recoverCopy(raw._id, String(owner), { expectedContentTag: copyVersion.contentTag(raw) });
  assert.equal(result.data.writeRevision, '1');
  assert.ok(preserved(copies.rows[0]).equals(preserved(raw)));
  assert.deepEqual(copies.rows[0].lifecycle, raw.lifecycle);
  copies.rows = [copy()];
  const pending = copies.rows[0];
  const enrolledAt = pending.lifecycle.enrolledAt;
  pending.lifecycle.enrolledAt = new Date();
  const saves = require('../services/draftSaveService');
  await saves.reserve(pending._id, String(owner), { requestId: randomUUID(), fields: { ...fields, date: '2027-01-01' },
    expectedContentTag: copyVersion.contentTag(pending), expectedEventTag: null });
  copies.rows[0].lifecycle.enrolledAt = enrolledAt;
  const before = BSON.serialize(copies.rows[0]);
  await assert.rejects(lifecycle.recoverCopy(pending._id, String(owner), { expectedContentTag: copyVersion.contentTag(copies.rows[0]) }), { code: 'LIFECYCLE_PENDING_SAVE' });
  assert.ok(BSON.serialize(copies.rows[0]).equals(before));
});

test('protected and unknown Event activity does not enroll; malformed and exhausted records fail safely', async () => {
  for (const extra of [{ entitlementProtection: undefined, lifecycle: undefined }, { status: 'published',
    publishedSnapshot: { fields, publishedAt: null, sourceWriteRevision: null } }, { entitlementProtection: {
    version: 1, state: 'paid-protected', source: 'stage6-entitlement-v1', verifiedAt: new Date() } }]) {
    const raw = event(extra);
    if (extra.lifecycle === undefined && Object.hasOwn(extra, 'lifecycle')) { delete raw.lifecycle; delete raw.entitlementProtection; }
    events.rows = [raw];
    const body = { expectedContentTag: eventVersion.contentTag(raw) };
    await lifecycle.activityEvent(String(id), String(owner), body);
    await assert.rejects(lifecycle.recoverEvent(String(id), String(owner), body), { code: 'LIFECYCLE_NOT_RECOVERABLE' });
    assert.equal(events.writes, 0);
  }
  events.rows = [event({ lifecycle: null })];
  await assert.rejects(lifecycle.readEvent(String(id), String(owner)), { statusCode: 503 });
  events.rows = [event({ writeRevision: Long.MAX_VALUE })];
  await assert.rejects(lifecycle.recoverEvent(String(id), String(owner), { expectedContentTag: eventVersion.contentTag(events.rows[0]) }), { statusCode: 503 });
});

async function api() {
  const users = new Map();
  authRepository.findByEmail = async email => [...users.values()].find(user => user.email === email);
  authRepository.findById = async key => users.get(key);
  authRepository.createUser = async data => {
    const user = { ...data, _id: users.size ? String(other) : String(owner), status: 'active', role: 'customer' };
    users.set(user._id, user); return user;
  };
  const sessions = new SessionCollection();
  server = createApp({ client: { db: () => ({ collection: () => sessions }) }, dbName: 'lifecycle-double-only',
    secret: 'synthetic-lifecycle-http-secret-long-enough', origins: [origin], production: false }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  function agent() {
    const cookies = new Map();
    return { csrf: '', async request(path, method = 'GET', body, headers = {}) {
      const response = await fetch(base + path, { method, headers: { Origin: origin,
        Cookie: [...cookies].map(([key, value]) => `${key}=${value}`).join('; '),
        'Content-Type': 'application/json', 'X-CSRF-Token': this.csrf, ...headers },
      ...(method === 'GET' ? {} : { body: JSON.stringify(body ?? {}) }) });
      for (const cookie of response.headers.getSetCookie()) {
        const pair = cookie.split(';')[0]; const index = pair.indexOf('='); cookies.set(pair.slice(0, index), pair.slice(index + 1));
      }
      const data = await response.json();
      if (data.csrfToken) this.csrf = data.csrfToken;
      return { status: response.status, data, headers: response.headers };
    }, async register() {
      await this.request('/api/auth/csrf');
      assert.equal((await this.request('/api/auth/register', 'POST', { name: 'Synthetic', email: `${randomUUID()}@example.test`, password: 'synthetic-only-password' })).status, 201);
    } };
  }
  const a = agent(); const b = agent(); await a.register(); await b.register();
  return { a, b, guest: agent() };
}

test('all new endpoints enforce authentication, owner, Origin, CSRF and strict preconditions', async () => {
  const { a, b, guest } = await api();
  events.rows = [event()]; const rawCopy = copy(); copies.rows = [rawCopy];
  const cases = [[`/api/events/${id}/recover-draft`, eventVersion.contentTag(events.rows[0])],
    [`/api/events/${id}/activity`, eventVersion.contentTag(events.rows[0])],
    [`/api/draft-recovery/${rawCopy._id}/recover-draft`, copyVersion.contentTag(rawCopy)]];
  for (const [path, tag] of cases) {
    const body = { expectedContentTag: tag };
    assert.equal((await guest.request(path, 'POST', body)).status, 401);
    assert.equal((await b.request(path, 'POST', body)).status, 404);
    assert.equal((await a.request(path, 'POST', body, { Origin: 'https://foreign.example' })).status, 403);
    assert.equal((await a.request(path, 'POST', body, { 'X-CSRF-Token': 'wrong' })).status, 403);
    assert.equal((await a.request(path, 'POST', {})).status, 428);
    assert.equal((await a.request(path, 'POST', { expectedContentTag: 'malformed' })).status, 400);
    for (const extra of [{ now: new Date().toISOString() }, { ownerId: String(other) }, { fields }, { paid: true }, { eligibility: 'verified-unpaid' }]) {
      assert.equal((await a.request(path, 'POST', { ...body, ...extra })).status, 400);
    }
    assert.equal((await a.request(path + '?owner=foreign', 'POST', body)).status, 400);
  }
  assert.equal(events.writes + copies.writes, 0);
});

test('owner read/list lifecycle is private; lifecycle409 leaves authentication valid', async () => {
  const { a } = await api();
  const raw = event(); events.rows = [raw];
  const read = await a.request(`/api/events/${id}`);
  assert.equal(read.status, 200); assert.equal(read.data.lifecycle.state, 'expired-recoverable');
  assert.equal(read.headers.get('cache-control'), 'no-store');
  const list = await a.request('/api/events');
  assert.equal(list.data.data.items[0].lifecycle.state, 'expired-recoverable');
  assert.equal(list.data.data.items[0].lifecycle.authorityContentTag, undefined);
  const recovered = await a.request(`/api/events/${id}/recover-draft`, 'POST', { expectedContentTag: read.data.data.contentTag });
  assert.equal(recovered.status, 200);
  const stale = await a.request(`/api/events/${id}/recover-draft`, 'POST', { expectedContentTag: read.data.data.contentTag });
  assert.equal(stale.status, 409);
  assert.equal((await a.request('/api/auth/me')).status, 200);
  events.rows[0].status = 'published'; events.rows[0].slug = 'synthetic-lifecycle';
  events.rows[0].publishedSnapshot = { fields, publishedAt: null, sourceWriteRevision: null };
  const publicRead = await a.request('/api/events/slug/synthetic-lifecycle');
  assert.equal(publicRead.status, 200);
  assert.equal(publicRead.data.lifecycle, undefined);
  assert.equal(publicRead.data.data.lifecycle, undefined);
  assert.equal(publicRead.data.data.entitlementProtection, undefined);
});

test('owner never-saved read/list and explicit HTTP recovery preserve the copy DTO contract', async () => {
  const { a, b } = await api();
  const raw = copy(); copies.rows = [raw];
  const endpoint = `/api/draft-recovery/${raw._id}`;
  const read = await a.request(endpoint);
  assert.equal(read.status, 200);
  assert.equal(read.data.lifecycle.authority, 'working-copy');
  assert.deepEqual(read.data.data.fields, raw.fields);
  assert.equal(read.data.data.lifecycle, undefined);
  assert.equal((await b.request(endpoint)).status, 404);
  const listed = await a.request('/api/draft-recovery');
  assert.equal(listed.data.data.items[0].lifecycle.state, 'expired-recoverable');
  assert.equal(listed.data.data.items[0].lifecycle.authorityContentTag, undefined);
  const recovered = await a.request(endpoint + '/recover-draft', 'POST', { expectedContentTag: read.data.data.contentTag });
  assert.equal(recovered.status, 200);
  assert.equal(recovered.data.lifecycle.state, 'active');
  assert.deepEqual(recovered.data.data.fields, raw.fields);
});
