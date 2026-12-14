const assert = require('node:assert/strict');
const { test, beforeEach, afterEach } = require('node:test');
const { once } = require('node:events');
const { randomUUID } = require('node:crypto');
const { ObjectId, Long, BSON } = require('mongoose').mongo;
const DraftRecovery = require('../models/DraftRecovery');
const Event = require('../models/Event');
const repository = require('../repositories/draftRecoveryRepository');
const service = require('../services/draftRecoveryService');
const eventService = require('../services/eventService');
const authRepository = require('../repositories/authRepository');
const version = require('../utils/draftRecoveryVersion');
const validation = require('../utils/draftRecoveryValidation');
const { EventCollectionDouble, clone } = require('../testSupport/eventCollection');
const SessionCollection = require('../testSupport/sessionCollection');
const { createApp } = require('../app');

const owner = new ObjectId();
const other = new ObjectId();
const origin = 'http://localhost:5173';
let collection, server, base;

function record(overrides = {}) {
  const scopeKey = `new:${randomUUID()}`;
  return { _id: version.identity(String(owner), scopeKey), owner, scopeKey, scopeKind: 'new',
    eventId: new ObjectId(), schemaVersion: 1, fields: validation.emptyFields(), manualBaseline: null,
    writeRevision: Long.ZERO, createdAt: new Date('2026-12-04T00:00:00Z'), updatedAt: new Date('2026-12-04T00:00:00Z'),
    lastMeaningfulActivityAt: null, saveIntent: null, ...overrides };
}

beforeEach(() => {
  // Owner status now checks whether the reserved Event exists. Keep that read
  // explicitly database-free in this working-copy-only fixture.
  Event.collection.findOne = async () => null;
  collection = new EventCollectionDouble();
  for (const method of ['findOne', 'findOneAndUpdate', 'find']) DraftRecovery.collection[method] = collection[method].bind(collection);
  DraftRecovery.collection.insertOne = async raw => {
    if (collection.rows.some(row => row._id === raw._id)) throw Object.assign(new Error('duplicate'), { code: 11000 });
    return collection.insertOne(raw);
  };
  eventService.canAccessOwnedEvent = async () => true;
});
afterEach(async () => {
  if (server) {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    server = null;
  }
});

test('incomplete fields accept every supported Event type without complete-Save validation changes', () => {
  for (const eventType of ['', ...require('../utils/eventContent').contentDefinition.eventType.enum]) {
    assert.equal(validation.validateFields({ ...validation.emptyFields(), eventType }).eventType, eventType);
  }
});

test('field whitelist rejects invalid types, enums, dates and times without truncation', () => {
  for (const change of [{ title: null }, { venue: 1 }, { eventType: 'conference' }, { language: 'fr' },
    { theme: 'unknown' }, { date: '2027-02-29' }, { date: '2026-1-01' }, { time: '24:00' },
    { time: '12:60' }, { password: 'forbidden' }]) {
    assert.throws(() => validation.validateFields({ ...validation.emptyFields(), ...change }), /invalid/);
  }
  assert.equal(validation.validateFields({ ...validation.emptyFields(), date: '2028-02-29', time: '23:59' }).time, '23:59');
});

test('field length boundaries and whole UTF-8 request size include metadata', () => {
  const fields = { ...validation.emptyFields(), title: 'a'.repeat(2000), venue: 'b'.repeat(2000), message: 'c'.repeat(10000) };
  assert.deepEqual(validation.validateFields(fields), fields);
  for (const [name, max] of [['title', 2000], ['venue', 2000], ['message', 10000]]) {
    assert.throws(() => validation.validateFields({ ...fields, [name]: 'a'.repeat(max + 1) }));
  }
  const overhead = Buffer.byteLength(JSON.stringify({ metadata: '' }));
  validation.validateBody({ metadata: 'a'.repeat(32768 - overhead) }, ['metadata']);
  assert.throws(() => validation.validateBody({ metadata: 'a'.repeat(32769 - overhead) }, ['metadata']), error => error.statusCode === 413);
  const unicode = { fields: { ...validation.emptyFields(), message: '🌷'.repeat(5000), title: 'ع'.repeat(2000), venue: 'ع'.repeat(2000) }, expectedContentTag: 'x'.repeat(5000) };
  validation.validateFields(unicode.fields);
  assert.throws(() => validation.validateBody(unicode, ['fields', 'expectedContentTag']), error => error.statusCode === 413);
});

test('schema accepts incomplete BSON Long and rejects invalid fields and negative revision', async () => {
  await new DraftRecovery(record()).validate();
  await assert.rejects(new DraftRecovery(record({ fields: { title: 5 } })).validate());
  await assert.rejects(new DraftRecovery(record({ writeRevision: -1n })).validate());
  assert.equal(DraftRecovery.schema.options.timestamps, undefined);
  assert.equal(DraftRecovery.schema.options.autoIndex, false);
});

test('stored revisions fail closed for missing, null, int, string, negative and unsigned counters', () => {
  for (const value of [undefined, null, 0, '0', Long.NEG_ONE, Long.UZERO]) {
    assert.throws(() => version.dto(record({ writeRevision: value })), error => error.statusCode === 503);
  }
  const raw = record(); delete raw.writeRevision;
  assert.throws(() => version.dto(raw), error => error.statusCode === 503);
});

test('revision boundaries reserve a following write after a fence and prevent overflow', () => {
  const raw = record({ writeRevision: Long.MAX_VALUE });
  assert.equal(version.dto(raw).writeRevision, '9223372036854775807');
  assert.throws(() => version.revision(raw, true), error => error.statusCode === 503);
  assert.throws(() => version.revision(record({ writeRevision: Long.MAX_VALUE.subtract(Long.ONE) }), true, true));
  version.revision(record({ writeRevision: Long.MAX_VALUE.subtract(Long.fromInt(2)) }), true, true);
});

test('tags enforce domain, identity, canonical decimal and revision bounds', () => {
  const raw = record();
  const tag = version.contentTag(raw);
  version.checkTag(raw, tag);
  assert.throws(() => version.checkTag(raw), error => error.statusCode === 428);
  for (const bad of [null, '', tag.replace('dr1:', 'v2:'), tag.replace(':0:', ':00:'), tag.replace(':0:', ':9223372036854775808:')]) {
    assert.throws(() => version.checkTag(raw, bad), error => error.statusCode === 400);
  }
  assert.throws(() => version.checkTag(raw, version.contentTag(record())), error => error.statusCode === 409);
  assert.notEqual(version.contentTag({ ...raw, fields: { ...raw.fields, title: 'changed' } }), tag);
});

test('stored allowlists reject hidden payloads and meaningful-activity/save-intent changes', () => {
  for (const change of [{ credentials: 'forbidden' }, { publishedSnapshot: {} }, { saveIntent: {} },
    { lastMeaningfulActivityAt: '2026-12-05' }, { lastMeaningfulActivityAt: new Date('invalid') },
    { lastMeaningfulActivityAt: new Date('2026-12-03') }, { schemaVersion: 2 }, { manualBaseline: {} }]) {
    assert.throws(() => version.assertRecord(record(change)), error => error.statusCode === 503);
  }
});

test('duplicate initialization reuses stable identity without replacing edits or reserved Event ID', async () => {
  const body = { workspaceKey: randomUUID() };
  const first = await service.open(String(owner), body);
  const saved = await service.update(first.data.id, String(owner), { fields: { ...first.data.fields, title: 'editing' }, expectedContentTag: first.data.contentTag });
  const second = await service.open(String(owner), body);
  assert.equal(first.created, true); assert.equal(second.created, false);
  assert.equal(second.data.eventId, first.data.eventId);
  assert.equal(second.data.contentTag, saved.contentTag);
  assert.equal(second.data.fields.title, 'editing');
  assert.equal(collection.rows.length, 1);
  const another = await service.open(String(other), body);
  assert.notEqual(another.data.id, first.data.id);
});

test('existing initialization derives baseline from owned Event, never client claims', async () => {
  const eventId = new ObjectId();
  const fields = { ...validation.emptyFields(), eventType: 'corporate', title: 'Server', date: '2027-01-02', time: '09:00', venue: 'Hall' };
  const tag = `v2:${eventId}:0:${'a'.repeat(64)}`;
  eventService.findOwnedEventById = async (id, account) => account === String(owner)
    ? { ...fields, date: '2027-01-02T00:00:00.000Z', _id: String(eventId), contentTag: tag, status: 'published' } : null;
  const opened = await service.open(String(owner), { eventId: String(eventId) });
  assert.deepEqual(opened.data.manualBaseline, { contentTag: tag, fields });
  assert.deepEqual(opened.data.fields, fields);
  await assert.rejects(service.open(String(other), { eventId: String(eventId) }), error => error.statusCode === 404);
  await assert.rejects(service.open(String(owner), { eventId: String(eventId), manualBaseline: {} }), error => error.statusCode === 400);
  eventService.canAccessOwnedEvent = async () => false;
  await assert.rejects(service.read(opened.data.id, String(owner)), error => error.statusCode === 404);
  assert.deepEqual((await service.list(String(owner), {})).items, []);
});

test('conditional repository updates return authoritative post-images and reject stale versions', async () => {
  const raw = record(); await repository.initialize(raw);
  const fields = { ...raw.fields, title: 'new fields' };
  const updated = await repository.updateFields(raw, String(owner), fields);
  assert.equal(updated.writeRevision.toString(), '1');
  assert.deepEqual(updated.fields, fields);
  assert.equal(version.dto(updated).contentTag, version.contentTag(collection.rows[0]));
  await assert.rejects(repository.updateFields(raw, String(owner), raw.fields), error => error.statusCode === 409);
  assert.equal(collection.lastOperation.options.returnDocument, 'after');
  assert.equal(collection.lastOperation.options.upsert, false);
});

test('fencing changes only BSON revision, including timestamps and reserved metadata', async () => {
  const raw = record(); await repository.initialize(raw);
  const result = await repository.fence(raw, String(owner));
  assert.deepEqual(BSON.serialize(result), BSON.serialize({ ...raw, writeRevision: Long.ONE }));
  assert.deepEqual(collection.lastOperation.update, { $inc: { writeRevision: Long.ONE } });
  assert.equal(result.lastMeaningfulActivityAt, null);
});

test('foreground activity changes only its timestamp and Int64 revision; passive reads never touch it', async () => {
  const raw = record(); await repository.initialize(raw);
  const before = BSON.serialize(raw);
  await service.read(raw._id, String(owner));
  await service.list(String(owner), {});
  assert.deepEqual(BSON.serialize(collection.rows[0]), before);
  const now = raw.createdAt.getTime() + 1000;
  const updated = await service.activity(raw._id, String(owner), { expectedContentTag: version.contentTag(raw) }, now);
  assert.equal(updated.ownerId, String(owner));
  assert.equal(updated.lastMeaningfulActivityAt, new Date(now).toISOString());
  assert.deepEqual(BSON.serialize(collection.rows[0]), BSON.serialize({ ...raw,
    lastMeaningfulActivityAt: new Date(now), writeRevision: Long.ONE }));
  const throttled = await service.activity(raw._id, String(owner), { expectedContentTag: updated.contentTag }, now + 59999);
  assert.equal(throttled.contentTag, updated.contentTag);
  const next = await service.activity(raw._id, String(owner), { expectedContentTag: updated.contentTag }, now + 60000);
  assert.equal(next.writeRevision, '2');
  await assert.rejects(service.activity(raw._id, String(owner), { expectedContentTag: updated.contentTag }, now + 120000), error => error.statusCode === 409);
});

test('activity and preservation sharing a revision have exactly one conditional winner', async () => {
  const raw = record(); await repository.initialize(raw);
  const attempts = await Promise.allSettled([
    repository.activity(raw, String(owner), raw.createdAt.getTime() + 1000),
    repository.updateFields(raw, String(owner), { ...raw.fields, title: 'Other tab' }),
  ]);
  assert.equal(attempts.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(attempts.find(result => result.status === 'rejected').reason.statusCode, 409);
  assert.equal(version.dto(collection.rows[0]).writeRevision, '1');
});

test('activity rejects invalid/exhausted counters and customer-supplied timestamps without writes', async () => {
  const raw = record({ writeRevision: Long.MAX_VALUE }); await repository.initialize(raw);
  const body = { expectedContentTag: version.contentTag(raw) };
  await assert.rejects(service.activity(raw._id, String(owner), body), error => error.statusCode === 503);
  await assert.rejects(service.activity(raw._id, String(owner), { ...body, lastMeaningfulActivityAt: new Date() }), error => error.statusCode === 400);
  assert.deepEqual(BSON.serialize(collection.rows[0]), BSON.serialize(raw));
});

test('exact BSON guard rejects changed fields and null/missing metadata without revision advancement', async () => {
  const raw = record(); await repository.initialize(raw);
  collection.rows[0].fields.title = 'outside modification';
  await assert.rejects(repository.fence(raw, String(owner)), error => error.statusCode === 409);
  collection.rows[0] = clone(raw); delete collection.rows[0].saveIntent;
  await assert.rejects(repository.fence(raw, String(owner)), error => error.statusCode === 409);
});

test('owner listing is bounded, paginated and omits private fields, tags and baseline', async () => {
  for (let index = 0; index < 3; index++) await service.open(String(owner), { workspaceKey: randomUUID() });
  await service.open(String(other), { workspaceKey: randomUUID() });
  const first = await service.list(String(owner), { limit: '2' });
  const second = await service.list(String(owner), { limit: '2', cursor: first.nextCursor });
  assert.equal(first.items.length, 2); assert.equal(second.items.length, 1); assert.equal(second.nextCursor, null);
  assert.equal(new Set([...first.items, ...second.items].map(item => item.id)).size, 3);
  for (const item of first.items) for (const name of ['fields', 'manualBaseline', 'owner', 'contentTag', 'message']) assert.equal(item[name], undefined);
  for (const query of [{ limit: '51' }, { limit: ['2'] }, { cursor: 'bad' }, { owner: String(other) }]) {
    await assert.rejects(service.list(String(owner), query), error => error.statusCode === 400);
  }
});

async function httpSetup() {
  const users = new Map();
  authRepository.findByEmail = async email => [...users.values()].find(user => user.email === email);
  authRepository.findById = async id => users.get(id);
  authRepository.createUser = async data => {
    const user = { ...data, _id: new ObjectId().toHexString(), status: 'active', role: 'customer' };
    users.set(user._id, user);
    return user;
  };
  const sessions = new SessionCollection();
  const app = createApp({ client: { db: () => ({ collection: () => sessions }) }, dbName: 'double-only',
    secret: 'synthetic-http-test-secret-at-least-32-bytes', origins: [origin], production: false });
  server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  base = `http://127.0.0.1:${server.address().port}`;
  function customer() {
    const cookies = new Map();
    return {
      csrf: '',
      async request(path, method = 'GET', body, headers = {}, raw = false) {
        const endpoint = path.startsWith('/api/') ? path : '/api/draft-recovery' + path;
        const response = await fetch(base + endpoint, { method, headers: {
          Origin: origin, Cookie: [...cookies].map(([key, value]) => `${key}=${value}`).join('; '),
          'Content-Type': 'application/json', 'X-CSRF-Token': this.csrf, ...headers,
        }, body: method === 'GET' ? undefined : raw ? body : JSON.stringify(body ?? {}) });
        for (const cookie of response.headers.getSetCookie()) {
          const pair = cookie.split(';')[0]; const index = pair.indexOf('=');
          cookies.set(pair.slice(0, index), pair.slice(index + 1));
        }
        const data = await response.json();
        if (data.csrfToken) this.csrf = data.csrfToken;
        return { status: response.status, data, headers: response.headers };
      },
      async register() {
        // The same agent and cookie jar can visit the existing authentication router.
        const prefix = '/api/auth';
        assert.equal((await this.request(prefix + '/csrf')).status, 200);
        assert.equal((await this.request(prefix + '/register', 'POST', { name: 'Synthetic', email: `${randomUUID()}@example.test`, password: 'synthetic-password-only' })).status, 201);
      },
    };
  }
  return customer;
}

test('HTTP authentication, Origin, CSRF, JSON and strict body/query allowlists', async () => {
  const customer = await httpSetup(); const guest = customer();
  assert.equal((await guest.request('/')).status, 401);
  const a = customer(); await a.register();
  const body = { workspaceKey: randomUUID() };
  assert.equal((await a.request('/open', 'POST', body, { 'X-CSRF-Token': 'wrong' })).status, 403);
  assert.equal((await a.request('/open', 'POST', body, { Origin: 'https://foreign.example' })).status, 403);
  assert.equal((await a.request('/open', 'POST', body, { 'Content-Type': 'text/plain' })).status, 403);
  for (const extra of [{ owner: String(other) }, { fields: {} }, { saveIntent: {} }, { manualBaseline: {} }]) {
    assert.equal((await a.request('/open', 'POST', { ...body, ...extra })).status, 400);
  }
  assert.equal((await a.request('/open?owner=foreign', 'POST', body)).status, 400);
  assert.equal((await a.request('/open', 'POST', '{broken', {}, true)).status, 400);
});

test('HTTP owner isolation applies to read/update/fence/list with safe DTOs', async () => {
  const customer = await httpSetup(); const a = customer(); const b = customer();
  await a.register(); await b.register();
  const opened = await a.request('/open', 'POST', { workspaceKey: randomUUID() });
  assert.equal(opened.status, 201); const data = opened.data.data;
  assert.equal(data.owner, undefined); assert.equal(data.scopeKey, undefined);
  assert.equal(opened.headers.get('cache-control'), 'no-store');
  assert.equal((await b.request('/' + data.id)).status, 404);
  assert.equal((await b.request('/' + data.id, 'PUT', { fields: data.fields, expectedContentTag: data.contentTag })).status, 404);
  assert.equal((await b.request('/' + data.id + '/revision-fence', 'POST', { expectedContentTag: data.contentTag })).status, 404);
  assert.deepEqual((await b.request('/')).data.data.items, []);
  assert.equal((await a.request('/invalid')).status, 400);
  assert.equal((await a.request('/' + 'a'.repeat(64))).status, 404);
});

test('HTTP write preconditions distinguish missing, malformed, stale and current tags', async () => {
  const customer = await httpSetup(); const a = customer(); await a.register();
  const data = (await a.request('/open', 'POST', { workspaceKey: randomUUID() })).data.data;
  const path = '/' + data.id;
  assert.equal((await a.request(path, 'PUT', { fields: data.fields })).status, 428);
  assert.equal((await a.request(path + '/revision-fence', 'POST', { expectedContentTag: 'bad' })).status, 400);
  const updated = await a.request(path, 'PUT', { fields: { ...data.fields, title: 'Incomplete محفوظ' }, expectedContentTag: data.contentTag });
  assert.equal(updated.status, 200);
  assert.equal((await a.request(path)).data.data.fields.title, 'Incomplete محفوظ');
  assert.equal((await a.request(path + '/revision-fence', 'POST', { expectedContentTag: data.contentTag })).status, 409);
  const fenced = await a.request(path + '/revision-fence', 'POST', { expectedContentTag: updated.data.data.contentTag });
  assert.equal(fenced.status, 200); assert.equal(fenced.data.data.writeRevision, '2');
});

test('HTTP activity requires owner, Origin, CSRF and strict conditional body; listings identify resumable progress', async () => {
  const customer = await httpSetup(); const a = customer(); const b = customer();
  await a.register(); await b.register();
  const opened = (await a.request('/open', 'POST', { workspaceKey: randomUUID() })).data.data;
  const endpoint = '/' + opened.id + '/activity';
  const body = { expectedContentTag: opened.contentTag };
  assert.equal((await customer().request(endpoint, 'POST', body)).status, 401);
  assert.equal((await b.request(endpoint, 'POST', body)).status, 404);
  assert.equal((await a.request(endpoint, 'POST', body, { 'X-CSRF-Token': 'wrong' })).status, 403);
  assert.equal((await a.request(endpoint, 'POST', body, { Origin: 'https://foreign.example' })).status, 403);
  assert.equal((await a.request(endpoint, 'POST', { ...body, owner: String(other) })).status, 400);
  assert.equal((await a.request(endpoint, 'POST', {})).status, 428);
  assert.equal((await a.request(endpoint, 'POST', { expectedContentTag: 'bad' })).status, 400);
  const active = await a.request(endpoint, 'POST', body);
  assert.equal(active.status, 200);
  assert.equal((await a.request(endpoint, 'POST', body)).status, 409);
  assert.equal(active.headers.get('cache-control'), 'no-store');
  const item = active.data.data;
  await a.request('/' + item.id, 'PUT', { expectedContentTag: item.contentTag, fields: { ...item.fields, title: 'Resume me' } });
  const list = (await a.request('/')).data.data;
  assert.equal(list.ownerId, item.ownerId);
  assert.equal(list.items[0].manuallySaved, false);
  assert.equal(list.items[0].hasProgress, true);
  assert.deepEqual((await b.request('/')).data.data.items, []);
});

test('VENTO-033 working-copy operators/projections cannot become filters, fields or owner selectors', async () => {
  const customer = await httpSetup(); const a = customer(); const b = customer();
  await a.register(); await b.register();
  const data = (await a.request('/open', 'POST', { workspaceKey: randomUUID() })).data.data;
  const endpoint = '/' + data.id;
  const before = BSON.serialize(collection.rows[0]);
  for (const extra of [{ projection: { title: '$manualBaseline' } }, { select: '+owner' },
    { $_internalSchemaXor: [{ owner: { $ne: null } }] }]) {
    assert.equal((await a.request('/open', 'POST', { workspaceKey: randomUUID(), ...extra })).status, 400);
    assert.equal((await a.request(endpoint, 'PUT', { fields: data.fields, expectedContentTag: data.contentTag, ...extra })).status, 400);
    assert.equal((await a.request(endpoint + '/revision-fence', 'POST', { expectedContentTag: data.contentTag, ...extra })).status, 400);
  }
  for (const fields of [{ ...data.fields, title: { $ne: null } }, { ...data.fields, projection: {} },
    Object.fromEntries(Object.entries(data.fields).filter(([key]) => key !== 'message'))]) {
    assert.equal((await a.request(endpoint, 'PUT', { fields, expectedContentTag: data.contentTag })).status, 400);
  }
  for (const query of ['?projection%5Btitle%5D=%24manualBaseline', '?owner%5B%24ne%5D=null', '?select=%2Bowner']) {
    assert.equal((await a.request('/' + query)).status, 400);
    assert.equal((await a.request(endpoint + query)).status, 400);
  }
  assert.equal((await b.request(endpoint)).status, 404);
  assert.equal((await b.request(endpoint, 'PUT', { fields: data.fields, expectedContentTag: data.contentTag })).status, 404);
  assert.equal((await b.request(endpoint + '/revision-fence', 'POST', { expectedContentTag: data.contentTag })).status, 404);
  assert.deepEqual((await b.request('/')).data.data.items, []);
  assert.deepEqual(BSON.serialize(collection.rows[0]), before);
  assert.deepEqual((await a.request(endpoint)).data.data.fields, data.fields);
});

test('HTTP complete UTF-8 payload limit rejects excess before persistence and sanitizes database failures', async () => {
  const customer = await httpSetup(); const a = customer(); await a.register();
  const data = (await a.request('/open', 'POST', { workspaceKey: randomUUID() })).data.data;
  const body = { fields: { ...data.fields, title: 'ع'.repeat(2000), venue: 'ع'.repeat(2000), message: '🌷'.repeat(5000) }, expectedContentTag: data.contentTag };
  assert.equal((await a.request('/' + data.id, 'PUT', body)).status, 200);
  body.fields.message = '🌷'.repeat(5000); body.padding = 'a'.repeat(9000);
  assert.equal((await a.request('/' + data.id, 'PUT', body)).status, 413);
  DraftRecovery.collection.findOne = async () => { throw new Error('mongodb://internal-secret-host/private'); };
  const failure = await a.request('/' + data.id);
  assert.equal(failure.status, 503);
  assert.equal(failure.data.message, 'Unable to complete working-copy request');
});
