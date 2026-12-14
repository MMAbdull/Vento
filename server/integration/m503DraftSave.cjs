// Explicit opt-in synthetic MongoDB only. No dotenv, fallback, drops or cleanup.
const assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { approvedUri } = require('./m4Guard.cjs');
const uri = approvedUri(process.env.VENTO_M503_TEST_URI);
if (!/^mongodb:\/\/127\.0\.0\.1:37147\/vento_m4_m503_20261205_[a-f0-9]+$/.test(uri)) throw new Error('Fresh M5-03 target required');
const mongoose = require('mongoose');
const { ObjectId, Long, BSON } = mongoose.mongo;
const { createApp } = require('../app');
const Event = require('../models/Event');
const DraftRecovery = require('../models/DraftRecovery');
const copies = require('../repositories/draftRecoveryRepository');
const eventRepo = require('../repositories/eventRepository');
const eventService = require('../services/eventService');
const intentVersion = require('../utils/draftSaveIntent');
const recoveryVersion = require('../utils/draftRecoveryVersion');

const origin = 'http://127.0.0.1:38154';
const fields = { eventType: 'corporate', title: 'M503 captured Save', date: '2027-06-05', time: '18:00',
  venue: 'Synthetic M503 hall', message: 'Synthetic protocol check', language: 'en', theme: 'classic-rose' };
let server, address, db, owner, other, dropPath = null, passed = 0;
let heldEventId = null, releaseManualInsert = null;

async function check(name, fn) {
  await fn(); passed++; console.log(`PASS ${String(passed).padStart(2, '0')} ${name}`);
}

function agent() {
  const cookies = new Map();
  return {
    csrf: '', id: '',
    async request(path, method = 'GET', body, headers = {}) {
      const response = await fetch(address + path, { method, headers: { Origin: origin,
        Cookie: [...cookies].map(([key, value]) => `${key}=${value}`).join('; '),
        'Content-Type': 'application/json', 'X-CSRF-Token': this.csrf, ...headers,
      }, body: method === 'GET' ? undefined : JSON.stringify(body ?? {}) });
      for (const cookie of response.headers.getSetCookie()) {
        const pair = cookie.split(';')[0]; const index = pair.indexOf('='); cookies.set(pair.slice(0, index), pair.slice(index + 1));
      }
      const data = await response.json(); if (data.csrfToken) this.csrf = data.csrfToken;
      return { status: response.status, data };
    },
    async register(email) {
      assert.equal((await this.request('/api/auth/csrf')).status, 200);
      const response = await this.request('/api/auth/register', 'POST', { name: 'Synthetic M503', email,
        password: 'Synthetic-M503-only-password-2026!' });
      assert.equal(response.status, 201); this.id = response.data.user.id;
    },
  };
}

const path = copy => '/api/draft-recovery/' + copy.id;
const command = (copy, extra = {}) => ({ intentId: copy.saveIntent?.id ?? copy.lastSave.id, expectedContentTag: copy.contentTag, ...extra });
const rawEvent = copy => Event.collection.findOne({ _id: new ObjectId(copy.eventId) }, { promoteLongs: false });
const rawCopy = copy => DraftRecovery.collection.findOne({ _id: copy.id }, { promoteLongs: false });
const read = async copy => (await owner.request(path(copy))).data.data;
const execute = (copy, extra) => owner.request(path(copy) + '/save', 'POST', command(copy, extra));
const reconcile = (copy, extra) => owner.request(path(copy) + '/reconcile-save', 'POST', command(copy, extra));
async function open(body = { workspaceKey: randomUUID() }) {
  const response = await owner.request('/api/draft-recovery/open', 'POST', body);
  assert.ok([200, 201].includes(response.status)); return response.data.data;
}
function reservation(copy, submitted = fields) {
  return { requestId: randomUUID(), fields: submitted, expectedContentTag: copy.contentTag,
    expectedEventTag: copy.manualBaseline?.contentTag ?? null };
}
async function reserve(copy, submitted) {
  const response = await owner.request(path(copy) + '/save-intent', 'POST', reservation(copy, submitted));
  assert.equal(response.status, 200); return response.data.data.recovery;
}
async function savedExisting() {
  const response = await owner.request('/api/events', 'POST', fields); assert.equal(response.status, 201);
  return open({ eventId: response.data.data._id });
}
function deferred() {
  let release, entered;
  const gate = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  return { release, entered, gate, started };
}

async function main() {
  await mongoose.connect(uri, { autoIndex: false, autoCreate: false, serverSelectionTimeoutMS: 2000 });
  db = mongoose.connection.db;
  const startup = await db.admin().command({ getCmdLineOpts: 1 });
  assert.equal(startup.parsed.net.bindIp, '127.0.0.1'); assert.equal(startup.parsed.net.port, 37147);
  assert.equal((await db.admin().command({ getParameter: 1, ttlMonitorEnabled: 1 })).ttlMonitorEnabled, false);
  assert.deepEqual(await db.listCollections().toArray(), [], 'Refusing a nonempty target');
  console.log(`ISOLATION VERIFIED ${uri}; loopback only, TTL off, fresh database, no cleanup`);
  const app = createApp({ client: mongoose.connection.getClient(), dbName: db.databaseName,
    secret: randomBytes(48).toString('hex'), origins: [origin], production: false });
  const normalJson = app.response.json;
  app.response.json = function (body) {
    if (dropPath === this.req.originalUrl && this.req.method === 'POST') {
      dropPath = null; this.socket.destroy(); return this;
    }
    return normalJson.call(this, body);
  };
  server = app.listen(38153, '127.0.0.1'); await once(server, 'listening'); address = 'http://127.0.0.1:38153';
  const nativeInsert = Event.collection.insertOne.bind(Event.collection);
  Event.collection.insertOne = async (...args) => {
    if (heldEventId === String(args[0]._id)) {
      heldEventId = null;
      console.log('Manual synthetic Event insert held before MongoDB');
      await new Promise(resolve => { releaseManualInsert = resolve; });
    }
    return nativeInsert(...args);
  };
  owner = agent(); other = agent(); await owner.register('m503-owner-a@example.test'); await other.register('m503-owner-b@example.test');

  await check('reservation persists canonical payload/identity before creating an Event', async () => {
    const copy = await open(); const pending = await reserve(copy);
    const raw = await rawCopy(copy);
    assert.equal(raw.saveIntent.contentHash, intentVersion.contentHash(fields));
    assert.equal(raw.writeRevision._bsontype, 'Long'); assert.equal(raw.saveIntent.eventId.toString(), copy.eventId);
    assert.equal(await rawEvent(copy), null); assert.equal(recoveryVersion.contentTag(raw), pending.contentTag);
  });

  await check('same-request concurrent reservation is idempotent; changed content conflicts', async () => {
    const copy = await open(); const body = reservation(copy);
    const replies = await Promise.all([owner.request(path(copy) + '/save-intent', 'POST', body), owner.request(path(copy) + '/save-intent', 'POST', body)]);
    assert.deepEqual(replies.map(reply => reply.status), [200, 200]);
    assert.equal((await rawCopy(copy)).writeRevision.toString(), '1');
    assert.equal((await owner.request(path(copy) + '/save-intent', 'POST', { ...body, fields: { ...fields, title: 'Changed binding' } })).status, 409);
  });

  await check('competing distinct reservations have exactly one atomic winner', async () => {
    const copy = await open(); const original = copies.reserveIntent; const hold = deferred(); let arrivals = 0;
    copies.reserveIntent = async (...args) => { if (++arrivals === 2) hold.release(); await hold.gate; return original(...args); };
    try {
      const replies = await Promise.all(['A', 'B'].map(title => owner.request(path(copy) + '/save-intent', 'POST', reservation(copy, { ...fields, title }))));
      assert.deepEqual(replies.map(reply => reply.status).sort(), [200, 409]);
      assert.equal((await rawCopy(copy)).writeRevision.toString(), '1');
    } finally { hold.release(); copies.reserveIntent = original; }
  });

  await check('simultaneous first Save executions claim once and create one reserved Event', async () => {
    const copy = await reserve(await open()); const original = copies.saveState; const hold = deferred(); let arrivals = 0;
    copies.saveState = async (...args) => {
      if (args[2].saveIntent?.state === 'attempted') { if (++arrivals === 2) hold.release(); await hold.gate; }
      return original(...args);
    };
    try {
      const replies = await Promise.all([execute(copy), execute(copy)]);
      assert.deepEqual(replies.map(reply => reply.status).sort(), [200, 409]);
      const fresh = await read(copy);
      assert.equal(fresh.saveIntent, null); assert.equal(fresh.eventId, copy.eventId);
      assert.equal(await Event.collection.countDocuments({ _id: new ObjectId(copy.eventId) }), 1);
      assert.equal((await rawEvent(copy)).writeRevision.toString(), '0');
      assert.equal((await open({ eventId: copy.eventId })).id, copy.id);
    } finally { hold.release(); copies.saveState = original; }
  });

  await check('lost first-create HTTP response returns the completed receipt without another Event write', async () => {
    const copy = await reserve(await open()); dropPath = path(copy) + '/save';
    await assert.rejects(execute(copy)); const before = BSON.serialize(await rawEvent(copy));
    const replay = await execute(copy); assert.equal(replay.status, 200); assert.equal(replay.data.data.state, 'saved');
    assert.deepEqual(BSON.serialize(await rawEvent(copy)), before);
  });

  await check('Event success plus acknowledgement outage reconciles without an Event rewrite', async () => {
    const copy = await reserve(await open()); const original = copies.saveState;
    copies.saveState = async (...args) => { if (args[2].lastSave) throw new Error('Synthetic acknowledgement failure'); return original(...args); };
    try {
      assert.equal((await execute(copy)).data.data.state, 'uncertain');
      assert.equal((await rawCopy(copy)).saveIntent.state, 'attempted');
    } finally { copies.saveState = original; }
    const before = BSON.serialize(await rawEvent(copy));
    assert.equal((await reconcile(await read(copy))).data.data.state, 'saved');
    assert.deepEqual(BSON.serialize(await rawEvent(copy)), before);
  });

  await check('delayed original insert loses safely to explicit immutable continuation and later edits', async () => {
    const copy = await reserve(await open()); const insert = Event.collection.insertOne.bind(Event.collection); const hold = deferred(); let calls = 0;
    Event.collection.insertOne = async (...args) => { if (++calls === 1) { hold.entered(); await hold.gate; } return insert(...args); };
    let delayed;
    try {
      delayed = execute(copy); await hold.started;
      const pending = await read(copy);
      assert.equal((await execute(pending)).data.data.state, 'uncertain');
      assert.equal(await rawEvent(copy), null);
      const continued = await execute(pending, { continueFirstCreate: true }); assert.equal(continued.data.data.state, 'saved');
      const event = continued.data.data.event;
      const changed = await owner.request('/api/events/' + event._id, 'PUT', { title: 'Later owner Save', expectedContentTag: event.contentTag });
      assert.equal(changed.status, 200); const before = BSON.serialize(await rawEvent(copy));
      hold.release(); const late = await delayed;
      assert.equal(late.data.data.state, 'conflict'); assert.equal(late.data.data.recovery.saveIntent, null);
      assert.deepEqual(BSON.serialize(await rawEvent(copy)), before);
      assert.equal(await Event.collection.countDocuments({ _id: new ObjectId(copy.eventId) }), 1);
    } finally { hold.release(); Event.collection.insertOne = insert; if (delayed) await delayed; }
  });

  await check('newer working-copy updates survive delayed first Save and baseline acknowledgement', async () => {
    const copy = await reserve(await open()); const create = eventService.createReservedEvent; const hold = deferred();
    eventService.createReservedEvent = async (...args) => { hold.entered(); await hold.gate; return create(...args); };
    let operation;
    try {
      operation = execute(copy); await hold.started; const fresh = await read(copy);
      const newer = { ...fields, title: 'Newer incomplete progress', venue: '' };
      assert.equal((await owner.request(path(copy), 'PUT', { fields: newer, expectedContentTag: fresh.contentTag })).status, 200);
      hold.release(); const saved = (await operation).data.data;
      assert.equal(saved.state, 'saved'); assert.deepEqual(saved.recovery.fields, newer);
      assert.equal(saved.event.title, fields.title); assert.equal(saved.recovery.manualBaseline.fields.title, fields.title);
    } finally { hold.release(); eventService.createReservedEvent = create; if (operation) await operation; }
  });

  await check('existing Save and working-copy fence/update interleavings preserve newer fields', async () => {
    const copy = await reserve(await savedExisting(), { ...fields, title: 'Captured existing update' });
    const update = eventRepo.updateOwnedEvent; const hold = deferred();
    eventRepo.updateOwnedEvent = async (...args) => { hold.entered(); await hold.gate; return update(...args); };
    let operation;
    try {
      operation = execute(copy); await hold.started; let fresh = await read(copy);
      assert.equal((await owner.request(path(copy), 'PUT', { fields: { ...fields, message: 'Newer local message' }, expectedContentTag: fresh.contentTag })).status, 200);
      fresh = await read(copy); assert.equal((await owner.request(path(copy) + '/revision-fence', 'POST', { expectedContentTag: fresh.contentTag })).status, 200);
      hold.release(); const saved = (await operation).data.data;
      assert.equal(saved.state, 'saved'); assert.equal(saved.recovery.fields.message, 'Newer local message');
      assert.equal(saved.event.title, 'Captured existing update');
    } finally { hold.release(); eventRepo.updateOwnedEvent = update; if (operation) await operation; }
  });

  await check('existing Event Save versus Event fence has one native winner, never two revisions', async () => {
    const copy = await reserve(await savedExisting(), { ...fields, title: 'Race payload' });
    const originalUpdate = eventRepo.updateOwnedEvent; const originalFence = eventRepo.fenceOwnedEvent;
    const hold = deferred(); let arrivals = 0;
    const wait = async () => { if (++arrivals === 2) hold.release(); await hold.gate; };
    eventRepo.updateOwnedEvent = async (...args) => { hold.entered(); await wait(); return originalUpdate(...args); };
    eventRepo.fenceOwnedEvent = async (...args) => { await wait(); return originalFence(...args); };
    try {
      const save = execute(copy);
      await hold.started;
      const fresh = await read(copy);
      const replies = await Promise.all([save, reconcile(fresh, { resolution: 'fence' })]);
      assert.ok(replies.every(reply => reply.status === 200));
      const stored = await rawEvent(copy); assert.equal(stored.writeRevision.toString(), '1');
      assert.ok([fields.title, 'Race payload'].includes(stored.title));
    } finally { hold.release(); eventRepo.updateOwnedEvent = originalUpdate; eventRepo.fenceOwnedEvent = originalFence; }
  });

  await check('unchanged verification cannot clear uncertainty; explicit fence/accept permits a new Save', async () => {
    const copy = await reserve(await savedExisting(), { ...fields, title: 'Retry as a fresh intent' });
    const update = eventService.updateOwnedEvent;
    eventService.updateOwnedEvent = async () => { throw new Error('Disconnected before Event dispatch'); };
    try { assert.equal((await execute(copy)).data.data.state, 'uncertain'); } finally { eventService.updateOwnedEvent = update; }
    let fresh = await read(copy);
    assert.equal((await reconcile(fresh)).data.data.state, 'uncertain');
    const fenced = (await reconcile(fresh, { resolution: 'fence' })).data.data;
    assert.equal(fenced.state, 'conflict'); assert.equal(fenced.event.writeRevision, '1');
    assert.equal((await reconcile(fenced.recovery, { resolution: 'accept-current', expectedEventTag: copy.saveIntent.expectedEventTag })).status, 409);
    const accepted = (await reconcile(fenced.recovery, { resolution: 'accept-current', expectedEventTag: fenced.event.contentTag })).data.data;
    assert.equal(accepted.state, 'superseded'); assert.equal(accepted.recovery.fields.title, 'Retry as a fresh intent');
    fresh = await reserve(accepted.recovery, accepted.recovery.fields);
    assert.equal((await execute(fresh)).data.data.event.writeRevision, '2');
  });

  await check('missing first Event never proves cancellation; continuation is explicit and content-bound', async () => {
    const copy = await reserve(await open()); const raw = await rawCopy(copy);
    await copies.saveState(raw, owner.id, { saveIntent: { ...raw.saveIntent, state: 'attempted', attemptedAt: new Date() } });
    const fresh = await read(copy);
    for (const resolution of ['inspect', 'fence', 'accept-current']) assert.equal((await reconcile(fresh, { resolution })).data.data.state, 'uncertain');
    assert.equal(await rawEvent(copy), null);
    const response = await execute(fresh, { continueFirstCreate: true }); assert.equal(response.data.data.state, 'saved');
  });

  await check('completed old intents cannot overwrite a later protocol Save', async () => {
    const first = await reserve(await open()); const saved = (await execute(first)).data.data;
    const second = await reserve(saved.recovery, { ...fields, title: 'Second manual Save' });
    assert.equal((await execute(second)).data.data.state, 'saved'); const before = BSON.serialize(await rawEvent(first));
    assert.equal((await execute(first)).status, 409);
    assert.deepEqual(BSON.serialize(await rawEvent(first)), before);
  });

  await check('private Save preserves frozen snapshot, stable slug, ownership and RSVP; explicit Publish Updates remains required', async () => {
    const copy = await savedExisting();
    const published = (await owner.request('/api/events/' + copy.eventId + '/publish', 'PUT', { expectedContentTag: copy.manualBaseline.contentTag })).data.data;
    const adopted = (await owner.request(path(copy) + '/reconcile-save', 'POST', { intentId: null, resolution: 'accept-current',
      expectedContentTag: copy.contentTag, expectedEventTag: published.contentTag })).data.data.recovery;
    assert.equal((await agent().request('/api/events/' + copy.eventId + '/rsvps', 'POST', { guestName: 'M503 synthetic guest', status: 'not-attending', guestCount: 0 })).status, 201);
    const before = await rawEvent(copy); const rsvpsBefore = await db.collection('rsvps').find({ event: before._id }).toArray();
    const pending = await reserve(adopted, { ...fields, title: 'Private M503 update' });
    const saved = (await execute(pending)).data.data; assert.equal(saved.state, 'saved');
    const after = await rawEvent(copy);
    assert.deepEqual(BSON.serialize(after.publishedSnapshot), BSON.serialize(before.publishedSnapshot));
    assert.equal(after.slug, before.slug); assert.equal(String(after.owner), String(before.owner));
    assert.deepEqual(await db.collection('rsvps').find({ event: before._id }).toArray(), rsvpsBefore);
    assert.equal((await agent().request('/api/events/slug/' + published.slug)).data.data.title, fields.title);
    const update = await owner.request('/api/events/' + copy.eventId + '/publish', 'PUT', { expectedContentTag: saved.event.contentTag });
    assert.equal(update.status, 200); assert.equal(update.data.data.slug, published.slug);
    assert.equal((await agent().request('/api/events/slug/' + published.slug)).data.data.title, 'Private M503 update');
  });

  await check('authentication, CSRF, Origin, foreign scopes and strict request boundaries reject unauthorized writes', async () => {
    const copy = await open(); const body = reservation(copy); const endpoint = path(copy) + '/save-intent';
    assert.equal((await agent().request(endpoint, 'POST', body)).status, 401);
    assert.equal((await owner.request(endpoint, 'POST', body, { 'X-CSRF-Token': 'bad' })).status, 403);
    assert.equal((await owner.request(endpoint, 'POST', body, { Origin: 'https://foreign.example' })).status, 403);
    assert.equal((await other.request(endpoint, 'POST', body)).status, 404);
    assert.equal((await owner.request(endpoint, 'POST', { ...body, eventId: new ObjectId().toHexString() })).status, 400);
    assert.equal((await owner.request(endpoint, 'POST', { ...body, fields: { ...fields, title: '' } })).status, 400);
    const pending = await reserve(copy);
    for (const suffix of ['/save', '/reconcile-save']) assert.equal((await other.request(path(copy) + suffix, 'POST', command(pending))).status, 404);
    assert.equal((await owner.request(path(copy) + '/save', 'POST', command(pending, { expectedContentTag: copy.contentTag }))).status, 409);
    assert.equal(await rawEvent(copy), null);
  });

  await check('reserved-ID collision with another owner never leaks or modifies the foreign Event', async () => {
    const copy = await reserve(await open()); await eventService.createReservedEvent({ ...fields, owner: other.id }, copy.eventId);
    const before = BSON.serialize(await rawEvent(copy)); const response = await execute(copy);
    assert.equal(response.status, 409); assert.equal(response.data.data, undefined);
    assert.deepEqual(BSON.serialize(await rawEvent(copy)), before);
  });

  await check('malformed intents and exhausted working revisions fail closed before Event writes', async () => {
    const broken = await reserve(await open());
    await DraftRecovery.collection.updateOne({ _id: broken.id }, { $set: { 'saveIntent.contentHash': '0'.repeat(64) } });
    assert.equal((await owner.request(path(broken))).status, 503); assert.equal((await execute(broken)).status, 503);
    const full = await reserve(await open());
    await DraftRecovery.collection.updateOne({ _id: full.id }, { $set: { writeRevision: Long.MAX_VALUE.subtract(Long.ONE) } });
    assert.equal((await execute(await read(full))).status, 503); assert.equal(await rawEvent(full), null);
  });

  await check('M506 legacy-size manual payload and UTF-8 envelope remain compatible without relaxing autosave', async () => {
    const complete = { ...fields, title: 'T'.repeat(2001), venue: 'V'.repeat(2001), message: 'س'.repeat(14200) };
    const bytes = Buffer.byteLength(JSON.stringify(complete), 'utf8');
    assert.ok(bytes < 32768 && bytes > 32000);
    const legacy = await owner.request('/api/events', 'POST', complete);
    assert.equal(legacy.status, 201);
    const copy = await open({ eventId: legacy.data.data._id });
    assert.ok(Buffer.byteLength(JSON.stringify(reservation(copy, complete)), 'utf8') > 32768);
    const pending = await reserve(copy, { ...complete, title: 'N'.repeat(2002) });
    const saved = (await execute(pending)).data.data;
    assert.equal(saved.state, 'saved');
    assert.equal(saved.event.title, 'N'.repeat(2002));
    assert.equal(saved.recovery.fields.title, complete.title);
    assert.equal((await owner.request(path(saved.recovery), 'PUT', { fields: complete,
      expectedContentTag: saved.recovery.contentTag })).status, 400);
    assert.equal((await owner.request(path(saved.recovery) + '/save-intent', 'POST', {
      ...reservation(saved.recovery), fields: { ...complete, message: 'س'.repeat(17000) } })).status, 413);
  });

  console.log(JSON.stringify({ pass: passed, fail: 0, database: db.databaseName, mongoose: mongoose.version,
    mongooseDriver: require('node:module').createRequire(require.resolve('mongoose'))('mongodb/package.json').version }));
  if (process.argv.includes('--serve')) {
    console.log('Synthetic M503 API ready on 127.0.0.1:38153; send stop on stdin');
    await new Promise(resolve => {
      process.stdin.setEncoding('utf8'); process.stdin.resume();
      process.stdin.on('data', value => {
        for (const line of value.trim().split('\n')) {
          if (line === 'stop') { releaseManualInsert?.(); resolve(); continue; }
          try {
            const command = JSON.parse(line);
            if (command.action === 'release') {
              releaseManualInsert?.(); releaseManualInsert = null;
            } else if (command.action === 'hold-next-create' && /^[a-f0-9]{24}$/.test(command.eventId)) {
              heldEventId = command.eventId;
            } else if (command.action === 'drop-next-save-response' && /^[a-f0-9]{64}$/.test(command.id)) {
              dropPath = '/api/draft-recovery/' + command.id + '/save';
            } else throw Error('Unsupported manual control');
            console.log('Manual synthetic control acknowledged: ' + command.action);
          } catch { console.log('Manual synthetic control rejected'); }
        }
      });
    });
    process.stdin.pause();
  }
}

main().catch(error => { console.error('FAIL M503', error.name, error.message); process.exitCode = 1; }).finally(async () => {
  server?.closeAllConnections();
  if (server) await new Promise(resolve => server.close(resolve));
  await mongoose.disconnect();
});
