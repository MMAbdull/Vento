const assert = require('node:assert/strict');
const { test, beforeEach, afterEach } = require('node:test');
const { once } = require('node:events');
const { randomUUID, createHash } = require('node:crypto');
const { ObjectId, Long, BSON } = require('mongoose').mongo;
const Event = require('../models/Event');
const DraftRecovery = require('../models/DraftRecovery');
const events = require('../services/eventService');
const recovery = require('../services/draftRecoveryService');
const saves = require('../services/draftSaveService');
const repository = require('../repositories/draftRecoveryRepository');
const version = require('../utils/draftRecoveryVersion');
const intents = require('../utils/draftSaveIntent');
const authRepository = require('../repositories/authRepository');
const { EventCollectionDouble, clone } = require('../testSupport/eventCollection');
const SessionCollection = require('../testSupport/sessionCollection');
const { createApp } = require('../app');

const owner = new ObjectId().toHexString();
const other = new ObjectId().toHexString();
const fields = { eventType: 'corporate', title: 'Captured Save', date: '2027-06-04', time: '18:00',
  venue: 'Synthetic hall', message: '', language: 'en', theme: 'classic-rose' };
const original = { create: events.createReservedEvent, update: events.updateOwnedEvent, state: repository.saveState };
let copies, eventCollection, server, base;

function install(model, collection) {
  for (const name of ['findOne', 'findOneAndUpdate', 'find']) model.collection[name] = collection[name].bind(collection);
  model.collection.insertOne = async raw => {
    if (collection.rows.some(row => String(row._id) === String(raw._id))) throw Object.assign(new Error('duplicate'), { code: 11000 });
    return collection.insertOne(raw);
  };
}

beforeEach(() => {
  copies = new EventCollectionDouble(); eventCollection = new EventCollectionDouble();
  install(DraftRecovery, copies); install(Event, eventCollection);
  events.createReservedEvent = original.create; events.updateOwnedEvent = original.update; repository.saveState = original.state;
});
afterEach(async () => {
  if (server) {
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); server = null;
  }
});

async function draft(account = owner) {
  return (await recovery.open(account, { workspaceKey: randomUUID() })).data;
}

function reservation(copy, changes = {}) {
  return { requestId: randomUUID(), fields, expectedContentTag: copy.contentTag,
    expectedEventTag: copy.manualBaseline?.contentTag ?? null, ...changes };
}

async function reserve(copy, changes) {
  return saves.reserve(copy.id, owner, reservation(copy, changes));
}

function command(copy, extra = {}) {
  return { intentId: copy.saveIntent?.id ?? copy.lastSave.id, expectedContentTag: copy.contentTag, ...extra };
}

function deferred() {
  let release, entered;
  const gate = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  return { gate, release, started, entered };
}

test('M5-02 record tags remain byte-compatible before optional Save metadata exists', async () => {
  const copy = await draft(); const raw = copies.rows[0];
  const bytes = BSON.serialize(Object.fromEntries(['_id', ...version.GUARDED.filter(name => name !== 'lastSave')].map(key => [key, raw[key]])));
  const tag = `dr1:${raw._id}:0:${createHash('sha256').update(bytes).digest('hex')}`;
  assert.equal(copy.contentTag, tag);
  assert.equal(Object.hasOwn(raw, 'lastSave'), false);
});

test('reservation is durable, immutable and canonical before any Event is created', async () => {
  const copy = await draft();
  const body = reservation(copy, { fields: { ...fields, title: '  Captured Save  ' } });
  const reserved = await saves.reserve(copy.id, owner, body);
  assert.equal(eventCollection.rows.length, 0);
  assert.equal(reserved.state, 'reserved');
  assert.equal(reserved.recovery.saveIntent.fields.title, 'Captured Save');
  assert.equal(reserved.recovery.fields.title, '  Captured Save  ');
  assert.equal(reserved.recovery.saveIntent.contentHash, intents.contentHash(fields));
  assert.equal(reserved.recovery.saveIntent.eventId, copy.eventId);
  const writes = copies.writes;
  const duplicate = await saves.reserve(copy.id, owner, body);
  assert.equal(duplicate.recovery.contentTag, reserved.recovery.contentTag);
  assert.equal(copies.writes, writes);
  await assert.rejects(saves.reserve(copy.id, owner, { ...body, fields: { ...fields, title: 'Changed' } }), error => error.statusCode === 409);
  await assert.rejects(reserve(reserved.recovery, { fields: { ...fields, title: 'Another request' } }), error => error.statusCode === 409);
});

test('complete-content, request identity and strict envelope validation precede reservation', async () => {
  const copy = await draft();
  for (const change of [{ fields: { ...fields, title: ' ' } }, { fields: { ...fields, venue: '' } },
    { fields: { ...fields, date: 'not-a-date' } }, { requestId: 'bad' }, { owner: other },
    { baseline: {} }, { eventId: new ObjectId().toHexString() }]) {
    await assert.rejects(reserve(copy, change), error => error.statusCode === 400);
  }
  await assert.rejects(reserve(copy, { expectedContentTag: undefined }), error => error.statusCode === 428);
  await assert.rejects(reserve(copy, { expectedEventTag: undefined }), error => error.statusCode === 428);
  assert.equal(copies.rows[0].saveIntent, null); assert.equal(eventCollection.rows.length, 0);
});

test('same-request concurrent reservations reuse one immutable winner; incompatible requests conflict', async () => {
  const copy = await draft(); const body = reservation(copy);
  const same = await Promise.all([saves.reserve(copy.id, owner, body), saves.reserve(copy.id, owner, body)]);
  assert.equal(same[0].recovery.saveIntent.id, same[1].recovery.saveIntent.id);
  assert.equal(copies.rows[0].writeRevision.toString(), '1');
  await assert.rejects(reserve(copy), error => error.statusCode === 409);
});

test('manual intents preserve legacy Event validation without relaxing autosave limits', async () => {
  for (const changes of [{ title: 'T'.repeat(2001) }, { venue: 'V'.repeat(2001) },
    { message: 'M'.repeat(10001) }, { time: 'evening', theme: 'legacy-theme' }, { date: '2027-02-30' }]) {
    const submitted = { ...fields, ...changes };
    const canonical = intents.eventFields(await events.prepareSaveFields(submitted, owner));
    const copy = await draft();
    const pending = (await reserve(copy, { fields: submitted })).recovery;
    assert.deepEqual(pending.saveIntent.fields, canonical);
    const saved = await saves.execute(copy.id, owner, command(pending));
    assert.equal(saved.state, 'saved');
    assert.deepEqual(saved.recovery.manualBaseline.fields, canonical);
    await assert.rejects(recovery.update(copy.id, owner, { fields: submitted,
      expectedContentTag: saved.recovery.contentTag }), error => error.statusCode === 400);
  }
});

test('large legacy initialization survives a newer manual acknowledgement without rewriting progress', async () => {
  const event = await events.createReservedEvent({ ...fields, title: 'T'.repeat(2001), owner }, new ObjectId().toHexString());
  const copy = (await recovery.open(owner, { eventId: event._id })).data;
  const pending = (await reserve(copy, { fields: { ...fields, title: 'N'.repeat(2002) } })).recovery;
  const saved = await saves.execute(copy.id, owner, command(pending));
  assert.equal(saved.state, 'saved');
  assert.equal(saved.recovery.fields.title, 'T'.repeat(2001));
  assert.equal(saved.recovery.manualBaseline.fields.title, 'N'.repeat(2002));
});

test('first Save uses the reserved Event ID, advances baseline, retains a receipt and reopens the same workspace', async () => {
  const copy = await draft(); const body = reservation(copy);
  const pending = (await saves.reserve(copy.id, owner, body)).recovery;
  const saved = await saves.execute(copy.id, owner, command(pending));
  assert.equal(saved.state, 'saved'); assert.equal(saved.event._id, copy.eventId);
  assert.equal(eventCollection.rows.length, 1);
  assert.equal(saved.recovery.saveIntent, null);
  assert.deepEqual(saved.recovery.manualBaseline.fields, fields);
  assert.equal(saved.recovery.manualBaseline.contentTag, saved.event.contentTag);
  assert.equal(saved.recovery.lastSave.id, pending.saveIntent.id);
  assert.equal(saved.recovery.lastMeaningfulActivityAt, null);
  const reopened = await recovery.open(owner, { eventId: copy.eventId });
  assert.equal(reopened.data.id, copy.id);
  const eventWrites = eventCollection.writes;
  assert.equal((await saves.execute(copy.id, owner, command(pending))).state, 'saved');
  assert.equal((await saves.reserve(copy.id, owner, body)).state, 'saved');
  await assert.rejects(saves.reserve(copy.id, owner, { ...body, expectedContentTag: saved.recovery.contentTag }), error => error.statusCode === 409);
  assert.equal(eventCollection.writes, eventWrites);
});

test('a duplicate completed identity with changed content conflicts and never writes', async () => {
  const copy = await draft(); const body = reservation(copy);
  const pending = (await saves.reserve(copy.id, owner, body)).recovery;
  await saves.execute(copy.id, owner, command(pending));
  const writes = eventCollection.writes;
  await assert.rejects(saves.reserve(copy.id, owner, { ...body, fields: { ...fields, title: 'Wrong reuse' } }), error => error.statusCode === 409);
  assert.equal(eventCollection.writes, writes);
});

test('newer working-copy fields survive Event execution and acknowledgement', async () => {
  const copy = (await reserve(await draft())).recovery; const hold = deferred();
  events.createReservedEvent = async (...args) => { hold.entered(); await hold.gate; return original.create(...args); };
  const operation = saves.execute(copy.id, owner, command(copy)); await hold.started;
  const current = await recovery.read(copy.id, owner);
  const newer = { ...fields, title: 'Newer editing progress', venue: '' };
  await recovery.update(copy.id, owner, { fields: newer, expectedContentTag: current.contentTag });
  hold.release(); const saved = await operation;
  assert.equal(saved.state, 'saved'); assert.deepEqual(saved.recovery.fields, newer);
  assert.equal(saved.event.title, fields.title); assert.equal(saved.recovery.manualBaseline.fields.title, fields.title);
});

test('failed acknowledgement is reconciled without repeating the committed Event write', async () => {
  const copy = (await reserve(await draft())).recovery;
  repository.saveState = async (...args) => {
    if (args[2].lastSave) throw new Error('Synthetic acknowledgement outage');
    return original.state(...args);
  };
  const failed = await saves.execute(copy.id, owner, command(copy));
  assert.equal(failed.state, 'uncertain'); assert.equal(eventCollection.rows.length, 1);
  assert.equal(copies.rows[0].saveIntent.state, 'attempted');
  const writes = eventCollection.writes; repository.saveState = original.state;
  const fresh = await recovery.read(copy.id, owner);
  const reconciled = await saves.reconcile(copy.id, owner, command(fresh));
  assert.equal(reconciled.state, 'saved'); assert.equal(eventCollection.writes, writes);
});

test('lost attempt-claim response leaves no Event and requires explicit immutable first-create continuation', async () => {
  const copy = (await reserve(await draft())).recovery;
  repository.saveState = async (...args) => { await original.state(...args); throw new Error('Lost attempt receipt'); };
  await assert.rejects(saves.execute(copy.id, owner, command(copy)), /Lost attempt receipt/);
  repository.saveState = original.state;
  const fresh = await recovery.read(copy.id, owner);
  assert.equal((await saves.execute(copy.id, owner, command(fresh))).state, 'uncertain');
  assert.equal(eventCollection.rows.length, 0);
  const resumed = await saves.execute(copy.id, owner, command(fresh, { continueFirstCreate: true }));
  assert.equal(resumed.state, 'saved'); assert.equal(eventCollection.rows.length, 1);
});

test('delayed original first insert cannot duplicate or overwrite an explicitly continued and later edited Event', async () => {
  const copy = (await reserve(await draft())).recovery; const hold = deferred(); let calls = 0;
  events.createReservedEvent = async (...args) => {
    if (++calls === 1) { hold.entered(); await hold.gate; }
    return original.create(...args);
  };
  const delayed = saves.execute(copy.id, owner, command(copy)); await hold.started;
  const fresh = await recovery.read(copy.id, owner);
  const continued = await saves.execute(copy.id, owner, command(fresh, { continueFirstCreate: true }));
  assert.equal(continued.state, 'saved');
  const edited = await events.updateOwnedEvent(copy.eventId, owner, { title: 'Later confirmed fields' }, continued.event.contentTag);
  hold.release(); const late = await delayed;
  assert.equal(late.state, 'conflict'); assert.equal(late.recovery.saveIntent, null);
  assert.equal(eventCollection.rows.length, 1);
  assert.equal((await events.findOwnedEventById(copy.eventId, owner)).contentTag, edited.contentTag);
});

test('existing Event Save reuses guarded validation and never replays an attempted update', async () => {
  const event = await events.createEvent({ ...fields, owner });
  const copy = (await recovery.open(owner, { eventId: event._id })).data;
  const pending = (await reserve(copy, { fields: { ...fields, title: 'Existing saved update' } })).recovery;
  events.updateOwnedEvent = async () => { throw new Error('Disconnected before write'); };
  const failed = await saves.execute(copy.id, owner, command(pending));
  assert.equal(failed.state, 'uncertain');
  events.updateOwnedEvent = original.update; const writes = eventCollection.writes;
  const fresh = await recovery.read(copy.id, owner);
  assert.equal((await saves.execute(copy.id, owner, command(fresh))).state, 'uncertain');
  assert.equal(eventCollection.writes, writes);
  await assert.rejects(saves.execute(copy.id, owner, command(fresh, { continueFirstCreate: true })), /Continuation/);
});

test('unchanged GET cannot settle an attempted update; explicit fence and reviewed baseline allow a fresh Save', async () => {
  const event = await events.createEvent({ ...fields, owner });
  const copy = (await recovery.open(owner, { eventId: event._id })).data;
  const pending = (await reserve(copy, { fields: { ...fields, title: 'Unsaved intended title' } })).recovery;
  events.updateOwnedEvent = async () => { throw new Error('Disconnected before write'); };
  await saves.execute(copy.id, owner, command(pending)); events.updateOwnedEvent = original.update;
  let fresh = await recovery.read(copy.id, owner);
  const unchanged = await saves.reconcile(copy.id, owner, command(fresh, { resolution: 'accept-current', expectedEventTag: event.contentTag }));
  assert.equal(unchanged.state, 'uncertain'); assert.ok(unchanged.recovery.saveIntent);
  const fenced = await saves.reconcile(copy.id, owner, command(fresh, { resolution: 'fence' }));
  assert.equal(fenced.state, 'conflict'); assert.equal(fenced.event.writeRevision, '1');
  const accepted = await saves.reconcile(copy.id, owner, command(fenced.recovery, { resolution: 'accept-current', expectedEventTag: fenced.event.contentTag }));
  assert.equal(accepted.state, 'superseded');
  assert.equal(accepted.recovery.fields.title, 'Unsaved intended title');
  const next = (await reserve(accepted.recovery, { fields: accepted.recovery.fields })).recovery;
  const saved = await saves.execute(copy.id, owner, command(next));
  assert.equal(saved.state, 'saved'); assert.equal(saved.event.title, 'Unsaved intended title');
});

test('foreign Event changes require explicit version-bound baseline adoption, preserving edits', async () => {
  const event = await events.createEvent({ ...fields, owner });
  const copy = (await recovery.open(owner, { eventId: event._id })).data;
  const newer = await events.updateOwnedEvent(event._id, owner, { title: 'Another owner session' }, event.contentTag);
  await assert.rejects(reserve(copy), error => error.statusCode === 409);
  await assert.rejects(saves.reconcile(copy.id, owner, { intentId: null, expectedContentTag: copy.contentTag,
    resolution: 'accept-current', expectedEventTag: event.contentTag }), error => error.statusCode === 409);
  const adopted = await saves.reconcile(copy.id, owner, { intentId: null, expectedContentTag: copy.contentTag,
    resolution: 'accept-current', expectedEventTag: newer.contentTag });
  assert.equal(adopted.state, 'baseline-accepted');
  assert.equal(adopted.recovery.fields.title, fields.title);
  assert.equal(adopted.recovery.manualBaseline.fields.title, newer.title);
});

test('invalid intent state, canonical hash and revision exhaustion fail closed before Event writes', async () => {
  const copy = (await reserve(await draft())).recovery;
  const originalRaw = clone(copies.rows[0]);
  for (const changes of [{ state: 'completed' }, { contentHash: '0'.repeat(64) }, { expectedEventTag: 'bad' }]) {
    copies.rows[0] = clone(originalRaw); Object.assign(copies.rows[0].saveIntent, changes);
    await assert.rejects(recovery.read(copy.id, owner), error => error.statusCode === 503);
  }
  copies.rows[0] = originalRaw; copies.rows[0].writeRevision = Long.MAX_VALUE.subtract(Long.ONE);
  const current = await recovery.read(copy.id, owner);
  await assert.rejects(saves.execute(copy.id, owner, command(current)), error => error.statusCode === 503);
  assert.equal(eventCollection.rows.length, 0);
});

test('foreign reserved-ID duplicate does not leak or mutate the other owner Event', async () => {
  const copy = (await reserve(await draft())).recovery;
  await events.createReservedEvent({ ...fields, owner: other }, copy.eventId);
  const before = BSON.serialize(eventCollection.rows[0]);
  await assert.rejects(saves.execute(copy.id, owner, command(copy)), error => error.statusCode === 409);
  assert.deepEqual(BSON.serialize(eventCollection.rows[0]), before);
  assert.ok(copies.rows[0].saveIntent);
});

async function http() {
  const users = new Map(); const origin = 'http://localhost:5173';
  authRepository.findByEmail = async email => [...users.values()].find(user => user.email === email);
  authRepository.findById = async id => users.get(id);
  authRepository.createUser = async data => {
    const user = { ...data, _id: new ObjectId().toHexString(), status: 'active', role: 'customer' };
    users.set(user._id, user); return user;
  };
  const sessions = new SessionCollection();
  const app = createApp({ client: { db: () => ({ collection: () => sessions }) }, dbName: 'double-only',
    origins: [origin], secret: 'synthetic-promotion-http-secret-at-least-32-bytes', production: false });
  server = app.listen(0, '127.0.0.1'); await once(server, 'listening'); base = `http://127.0.0.1:${server.address().port}`;
  return function agent() {
    const cookies = new Map();
    return {
      csrf: '',
      async request(path, method = 'GET', body, headers = {}) {
        const response = await fetch(base + path, { method, headers: { Origin: origin,
          Cookie: [...cookies].map(([key, value]) => `${key}=${value}`).join('; '),
          'Content-Type': 'application/json', 'X-CSRF-Token': this.csrf, ...headers,
        }, body: method === 'GET' ? undefined : JSON.stringify(body ?? {}) });
        for (const cookie of response.headers.getSetCookie()) {
          const pair = cookie.split(';')[0]; const index = pair.indexOf('='); cookies.set(pair.slice(0, index), pair.slice(index + 1));
        }
        const data = await response.json(); if (data.csrfToken) this.csrf = data.csrfToken;
        return { status: response.status, data };
      },
      async register() {
        await this.request('/api/auth/csrf');
        assert.equal((await this.request('/api/auth/register', 'POST', {
          name: 'Synthetic', email: `${randomUUID()}@example.test`, password: 'synthetic-test-password',
        })).status, 201);
      },
    };
  };
}

test('HTTP Save protocol enforces session, Origin, CSRF, strict bodies and owner isolation', async () => {
  const agent = await http(); const a = agent(); const b = agent();
  assert.equal((await agent().request('/api/draft-recovery/' + 'a'.repeat(64) + '/save-intent', 'POST', {})).status, 401);
  await a.register(); await b.register();
  const copy = (await a.request('/api/draft-recovery/open', 'POST', { workspaceKey: randomUUID() })).data.data;
  const path = '/api/draft-recovery/' + copy.id; const body = reservation(copy);
  assert.equal((await a.request(path + '/save-intent', 'POST', body, { 'X-CSRF-Token': 'bad' })).status, 403);
  assert.equal((await a.request(path + '/save-intent', 'POST', body, { Origin: 'https://foreign.example' })).status, 403);
  assert.equal((await a.request(path + '/save-intent', 'POST', { ...body, owner: other })).status, 400);
  assert.equal((await b.request(path + '/save-intent', 'POST', body)).status, 404);
  const response = await a.request(path + '/save-intent', 'POST', body);
  assert.equal(response.status, 200); const pending = response.data.data.recovery;
  for (const endpoint of ['/save', '/reconcile-save']) {
    assert.equal((await b.request(path + endpoint, 'POST', command(pending))).status, 404);
    assert.equal((await a.request(path + endpoint, 'POST', command(pending), { 'X-CSRF-Token': 'bad' })).status, 403);
  }
  assert.equal((await a.request(path + '/save', 'POST', command(pending, { fields }))).status, 400);
  assert.equal((await a.request(path + '/save', 'POST', command(pending, { expectedContentTag: copy.contentTag }))).status, 409);
  const saved = await a.request(path + '/save', 'POST', command(pending));
  assert.equal(saved.status, 200); assert.equal(saved.data.data.state, 'saved');
  assert.equal(saved.data.data.recovery.owner, undefined);
  assert.equal(JSON.stringify(saved.data).includes('passwordHash'), false);
});

test('HTTP legacy Save/Publish contracts remain compatible with recovery-aware Save', async () => {
  const agent = await http(); const a = agent(); await a.register();
  const created = await a.request('/api/events', 'POST', fields); assert.equal(created.status, 201);
  const event = created.data.data;
  const published = await a.request('/api/events/' + event._id + '/publish', 'PUT', { expectedContentTag: event.contentTag });
  assert.equal(published.status, 200);
  const opened = (await a.request('/api/draft-recovery/open', 'POST', { eventId: event._id })).data.data;
  const pending = (await a.request('/api/draft-recovery/' + opened.id + '/save-intent', 'POST',
    reservation(opened, { fields: { ...fields, title: 'Private protocol Save' } }))).data.data.recovery;
  const saved = await a.request('/api/draft-recovery/' + opened.id + '/save', 'POST', command(pending));
  assert.equal(saved.data.data.state, 'saved');
  const publicBefore = await agent().request('/api/events/slug/' + published.data.data.slug);
  assert.equal(publicBefore.data.data.title, fields.title);
  const legacySave = await a.request('/api/events/' + event._id, 'PUT', { title: 'Later legacy Save', expectedContentTag: saved.data.data.event.contentTag });
  assert.equal(legacySave.status, 200);
  const update = await a.request('/api/events/' + event._id + '/publish', 'PUT', { expectedContentTag: legacySave.data.data.contentTag });
  assert.equal(update.status, 200); assert.equal(update.data.data.slug, published.data.data.slug);
  assert.equal((await agent().request('/api/events/slug/' + published.data.data.slug)).data.data.title, 'Later legacy Save');
});
