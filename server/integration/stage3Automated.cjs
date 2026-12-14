// Opt-in real integration tests. No dotenv, default URI, drops or cleanup jobs.
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { once } = require('node:events');
const { approvedUri } = require('./m4Guard.cjs');
const uri = approvedUri(process.env.VENTO_STAGE3_TEST_URI);
if (!/^mongodb:\/\/127\.0\.0\.1:37147\/vento_m4_stage3_at_[a-z0-9_]+$/.test(uri)) {
  throw new Error('Fresh Stage 3 disposable database name required');
}

const mongoose = require('mongoose');
const { Long, ObjectId, BSON } = mongoose.mongo;
const { createApp } = require('../app');
const Event = require('../models/Event');
const repo = require('../repositories/eventRepository');
const service = require('../services/eventService');
const { contentTag } = require('../utils/eventVersion');

const evidenceFolder = process.argv.includes('--m7') ? 'M7_2026-12-14'
  : process.argv.includes('--m606') ? 'M606_2026-12-13'
  : process.argv.includes('--m605') ? 'M605_2026-12-13'
  : process.argv.includes('--m509') ? 'M509_2026-12-07'
  : process.argv.includes('--m508') ? 'M508_2026-12-07'
  : process.argv.includes('--m507') ? 'M507_2026-12-07'
  : process.argv.includes('--m506') ? 'M506_2026-12-07'
  : process.argv.includes('--m505') ? 'M505_2026-12-06'
  : process.argv.includes('--m504') ? 'M504_2026-12-05'
  : process.argv.includes('--m503') ? 'M503_2026-12-05'
  : process.argv.includes('--vento033') ? 'VENTO033_2026-12-04' : null;
const reportDir = evidenceFolder
  ? path.resolve(__dirname, '../../../Vento-Codex/handoffs/Stage3_Handoffs', evidenceFolder, uri.split('/').at(-1))
  : path.resolve(__dirname, '../../../Vento-Codex/handoffs/Stage3_Handoffs/AT_2026-12-03',
    process.argv.includes('--final-pass') ? 'final-pass' : '.');
fs.mkdirSync(reportDir, { recursive: true });
const origin = 'http://127.0.0.1:38150';
const password = 'Synthetic-stage3-only-password-2026!';
const fields = { eventType: 'wedding', title: 'Synthetic invitation', date: '2027-04-02',
  time: '18:00', venue: 'Synthetic garden', message: '', language: 'en', theme: 'classic-rose' };
const results = [];
let server, db, app, address, owner, other, sequence = 0;
let dropResponse = null;
let browserFault = null;
const activityRequests = new Map(); // Synthetic harness observation only; never records bodies or credentials.
let releaseBrowserResponse = null;

async function check(at, name, fn) {
  try {
    await fn();
    results.push({ at, name, status: 'PASS' });
    console.log(`PASS ${at} ${name}`);
  } catch (error) {
    results.push({ at, name, status: 'FAIL', error: error.name, message: error.message.slice(0, 1400) });
    console.log(`FAIL ${at} ${name} (${error.name})`);
  }
}

function agent() {
  const cookies = new Map();
  return {
    csrf: '', ownerId: '',
    async request(route, method = 'GET', body, extraHeaders = {}) {
      const response = await fetch(address + route, { method, headers: {
        Origin: origin, Cookie: [...cookies].map(([key, value]) => `${key}=${value}`).join('; '),
        ...(method === 'GET' ? {} : { 'Content-Type': 'application/json', 'X-CSRF-Token': this.csrf }),
        ...extraHeaders,
      }, ...(method === 'GET' ? {} : { body: JSON.stringify(body ?? {}) }) });
      for (const cookie of response.headers.getSetCookie()) {
        const pair = cookie.split(';')[0];
        const index = pair.indexOf('=');
        cookies.set(pair.slice(0, index), pair.slice(index + 1));
      }
      const data = await response.json();
      if (data.csrfToken) this.csrf = data.csrfToken;
      return { status: response.status, data, cookieHeaders: response.headers.getSetCookie() };
    },
    async register(email) {
      assert.equal((await this.request('/api/auth/csrf')).status, 200);
      const result = await this.request('/api/auth/register', 'POST', { name: 'Synthetic tester', email, password });
      assert.equal(result.status, 201);
      this.ownerId = result.data.user.id;
    },
  };
}

async function create() {
  const result = await owner.request('/api/events', 'POST', { ...fields, title: `Synthetic AT fixture ${++sequence}` });
  assert.equal(result.status, 201);
  return result.data.data;
}

const raw = id => Event.collection.findOne({ _id: new ObjectId(id) }, { promoteLongs: false });
const route = event => `/api/events/${event._id}`;
const fence = event => owner.request(route(event) + '/revision-fence', 'POST', { expectedContentTag: event.contentTag });
const save = (event, changes = {}) => owner.request(route(event), 'PUT', { ...changes, expectedContentTag: event.contentTag });
const publish = event => owner.request(route(event) + '/publish', 'PUT', { expectedContentTag: event.contentTag });

// Force both real HTTP requests to pass their reads before releasing native writes.
async function race(methods, first, second) {
  let arrived = 0, release;
  const gate = new Promise(resolve => { release = resolve; });
  const originals = new Map();
  for (const name of new Set(methods)) {
    originals.set(name, repo[name]);
    repo[name] = async (...args) => {
      if (++arrived === 2) release();
      await gate;
      return originals.get(name)(...args);
    };
  }
  const timeout = setTimeout(release, 5000);
  try {
    const replies = await Promise.all([first(), second()]);
    assert.equal(arrived, 2);
    assert.deepEqual(replies.map(reply => reply.status).sort(), [200, 409]);
    return replies;
  } finally {
    clearTimeout(timeout);
    for (const [name, original] of originals) repo[name] = original;
  }
}

async function main() {
  for (const bad of [undefined, 'mongodb://127.0.0.1:37147/ventdb', 'mongodb://localhost:37147/vento_m4_stage3_at_x',
    'mongodb+srv://remote/vento_m4_stage3_at_x', 'mongodb://127.0.0.1:27017/vento_m4_stage3_at_x']) {
    assert.throws(() => approvedUri(bad));
  }
  await mongoose.connect(uri, { autoIndex: false, autoCreate: false, serverSelectionTimeoutMS: 2000 });
  db = mongoose.connection.db;
  const startup = await db.admin().command({ getCmdLineOpts: 1 });
  assert.equal(startup.parsed.net.bindIp, '127.0.0.1');
  assert.equal(startup.parsed.net.port, 37147);
  assert.equal((await db.admin().command({ getParameter: 1, ttlMonitorEnabled: 1 })).ttlMonitorEnabled, false);
  assert.deepEqual(await db.listCollections().toArray(), [], 'Refusing to reuse a nonempty database');

  app = createApp({ client: mongoose.connection.getClient(), dbName: db.databaseName,
    secret: randomBytes(48).toString('hex'), origins: [origin], production: false });
  const normalJson = app.response.json;
  app.response.json = function (body) {
    const endpoint = this.req.originalUrl.split('?')[0];
    if (browserFault?.mode === 'delay-response' && endpoint === browserFault.path && this.req.method === browserFault.method) {
      const delayMs = browserFault.delayMs;
      browserFault = null;
      releaseBrowserResponse = () => normalJson.call(this, body);
      if (delayMs) setTimeout(() => { releaseBrowserResponse?.(); releaseBrowserResponse = null; }, delayMs);
      console.log('Browser response held');
      return this;
    }
    if (dropResponse && this.req.originalUrl.split('?')[0] === dropResponse.path && this.req.method === dropResponse.method) {
      dropResponse = null;
      this.socket.destroy();
      return this;
    }
    return normalJson.call(this, body);
  };
  server = require('node:http').createServer((req, res) => {
    if ((process.argv.includes('--m606') || process.argv.includes('--m7')) && /^\/api\/(auth|events\/[a-f0-9]{24}|draft-recovery\/[a-f0-9]{64})\/activity$/.test(req.url)) {
      activityRequests.set(req.url, (activityRequests.get(req.url) ?? 0) + 1);
    }
    if (browserFault?.mode === 'disconnect-before' && req.url.split('?')[0] === browserFault.path && req.method === browserFault.method) {
      browserFault = null;
      req.socket.destroy();
      console.log('Browser request disconnected before application dispatch');
      return;
    }
    app(req, res);
  }).listen(38149, '127.0.0.1');
  await once(server, 'listening');
  address = 'http://127.0.0.1:38149';
  owner = agent(); other = agent();
  await owner.register('at-owner-a@example.test');
  await other.register('at-owner-b@example.test');

  await check('AT-01', 'two same-tag saves released together have exactly one native MongoDB winner', async () => {
    const event = await create();
    const replies = await race(['updateOwnedEvent'], () => save(event, { title: 'First contender' }), () => save(event, { title: 'Second contender' }));
    const winner = replies.find(reply => reply.status === 200).data.data;
    const stored = await raw(event._id);
    assert.equal(stored.title, winner.title);
    assert.equal(stored.writeRevision.toString(), '1');
    assert.equal(contentTag(stored), winner.contentTag);
  });
  await check('AT-01', 'save versus fence released after both reads yields one mutation', async () => {
    const event = await create();
    await race(['updateOwnedEvent', 'fenceOwnedEvent'], () => save(event, { venue: 'Concurrent private venue' }), () => fence(event));
    assert.equal((await raw(event._id)).writeRevision.toString(), '1');
  });
  await check('AT-01', 'two simultaneous revision fences increment exactly once', async () => {
    const event = await create();
    const before = await raw(event._id);
    await race(['fenceOwnedEvent'], () => fence(event), () => fence(event));
    assert.deepEqual(await raw(event._id), { ...before, writeRevision: Long.ONE });
  });
  await check('AT-01', 'already-read delayed save cannot arrive after a successful fence', async () => {
    const event = await create();
    let entered, release;
    const arrived = new Promise(resolve => { entered = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    const original = repo.updateOwnedEvent;
    repo.updateOwnedEvent = async (...args) => { entered(); await gate; return original(...args); };
    try {
      const delayed = save(event, { title: 'Delayed old version' });
      await arrived;
      assert.equal((await fence(event)).status, 200);
      release();
      assert.equal((await delayed).status, 409);
      assert.equal((await raw(event._id)).title, event.title);
    } finally { release(); repo.updateOwnedEvent = original; }
  });
  await check('AT-01', 'save versus publication cannot both mutate a shared version', async () => {
    const event = await create();
    await race(['updateOwnedEvent', 'publishOwnedEvent'], () => save(event, { title: 'Unsaved contender' }), () => publish(event));
    assert.equal((await raw(event._id)).writeRevision.toString(), '1');
  });
  await check('AT-02', 'private save and fence preserve frozen snapshot, timestamps and stable slug; explicit updates publish saved content', async () => {
    const event = await create();
    const first = (await publish(event)).data.data;
    const before = await raw(event._id);
    const saved = (await save(first, { title: 'PRIVATE NOT YET PUBLISHED', venue: 'Private venue' })).data.data;
    assert.deepEqual((await raw(event._id)).publishedSnapshot, before.publishedSnapshot);
    assert.equal((await agent().request('/api/events/slug/' + first.slug)).data.data.title, event.title);
    const preFence = await raw(event._id);
    const fenced = await fence(saved);
    assert.equal(fenced.status, 200);
    assert.deepEqual(await raw(event._id), { ...preFence, writeRevision: preFence.writeRevision.add(Long.ONE) });
    const updated = await publish(fenced.data.data);
    assert.equal(updated.status, 200);
    assert.equal(updated.data.data.slug, first.slug);
    assert.equal((await agent().request('/api/events/slug/' + first.slug)).data.data.title, 'PRIVATE NOT YET PUBLISHED');
  });
  await check('AT-03', 'legacy reads are write-free and first private save freezes old guest fields atomically', async () => {
    const event = await create();
    const legacyId = new ObjectId();
    const legacy = { ...(await raw(event._id)), _id: legacyId, status: 'published', slug: 'legacy-' + legacyId };
    delete legacy.contentModelVersion; delete legacy.publishedSnapshot; delete legacy.writeRevision;
    delete legacy.message; delete legacy.updatedAt;
    await Event.collection.insertOne(legacy);
    const before = await raw(String(legacyId));
    const visible = await agent().request('/api/events/slug/' + legacy.slug);
    assert.equal(visible.status, 200);
    assert.deepEqual(await raw(String(legacyId)), before);
    const owned = (await owner.request('/api/events/' + legacyId)).data.data;
    const result = await save(owned, { title: 'Private legacy edit' });
    assert.equal(result.status, 200);
    const after = await raw(String(legacyId));
    assert.equal(after.writeRevision.toString(), '1');
    assert.equal(after.publishedSnapshot.fields.title, before.title);
    assert.equal(after.publishedSnapshot.publishedAt, null);
    assert.equal((await agent().request('/api/events/slug/' + legacy.slug)).data.data.title, before.title);
  });
  await check('AT-04', 'BSON counter types, reserved exhaustion and returned post-image tags', async () => {
    const event = await create();
    assert.ok(Long.isLong((await raw(event._id)).writeRevision));
    const fenced = await fence(event);
    assert.equal(fenced.data.data.contentTag, contentTag(await raw(event._id)));
    for (const value of [null, 0, Long.NEG_ONE, Long.MAX_VALUE, Long.MAX_VALUE.subtract(Long.ONE)]) {
      const badId = new ObjectId();
      await Event.collection.insertOne({ ...(await raw(event._id)), _id: badId, writeRevision: value });
      let expected = event.contentTag;
      try { expected = contentTag(await raw(String(badId))); } catch { /* Invalid stored counter cannot issue a tag. */ }
      await assert.rejects(service.fenceOwnedEvent(String(badId), owner.ownerId, expected), { statusCode: 503 });
      assert.deepEqual((await raw(String(badId))).writeRevision, value);
    }
  });
  await check('AT-04', 'exact missing/null/date and nested snapshot guards reject unversioned interference', async () => {
    const event = await create();
    const first = (await publish(event)).data.data;
    const before = await raw(event._id);
    await Event.collection.updateOne({ _id: before._id }, { $set: { 'publishedSnapshot.fields.message': null } });
    await assert.rejects(repo.fenceOwnedEvent(before, owner.ownerId), { statusCode: 409 });
    const changed = await raw(event._id);
    assert.notEqual(contentTag(changed), first.contentTag);
    await Event.collection.updateOne({ _id: before._id }, { $set: { date: new Date(changed.date.getTime() + 1) } });
    await assert.rejects(repo.fenceOwnedEvent(changed, owner.ownerId), { statusCode: 409 });
  });
  await check('AT-04', 'managed ABA and identical frozen timestamps cannot restore old version eligibility', async () => {
    const event = await create();
    const before = await raw(event._id);
    const second = await repo.conditionalWrite(before, owner.ownerId, { title: 'B' }, before.updatedAt);
    const third = await repo.conditionalWrite(second, owner.ownerId, { title: before.title }, before.updatedAt);
    assert.equal(third.updatedAt.getTime(), before.updatedAt.getTime());
    assert.notEqual(contentTag(third), event.contentTag);
    await assert.rejects(repo.fenceOwnedEvent(before, owner.ownerId), { statusCode: 409 });
  });
  await check('AT-05', 'owner/session/CSRF/body/precondition isolation for fence and saved events', async () => {
    const event = await create();
    const body = { expectedContentTag: event.contentTag };
    assert.equal((await agent().request(route(event) + '/revision-fence', 'POST', body)).status, 401);
    assert.equal((await other.request(route(event))).status, 404);
    assert.equal((await other.request(route(event) + '/revision-fence', 'POST', body)).status, 404);
    assert.equal((await owner.request(route(event) + '/revision-fence', 'POST', body, { 'X-CSRF-Token': 'wrong' })).status, 403);
    for (const invalid of [[], { ...body, title: 'Injected' }, { expectedContentTag: 'bad' }]) {
      assert.equal((await owner.request(route(event) + '/revision-fence', 'POST', invalid)).status, 400);
    }
    assert.equal((await owner.request(route(event) + '/revision-fence', 'POST', {})).status, 428);
    assert.equal((await fence(event)).status, 200);
    assert.equal((await fence(event)).status, 409);
    assert.equal((await raw(event._id)).writeRevision.toString(), '1');
  });
  await check('AT-05', 'public frozen DTO omits private fields and owner listing is bounded and isolated', async () => {
    const event = await create();
    const first = (await publish(event)).data.data;
    await save(first, { message: 'PRIVATE SECRET MARKER' });
    const guest = await agent().request('/api/events/slug/' + first.slug);
    for (const key of ['owner', 'contentTag', 'writeRevision', 'publishedSnapshot', 'draftSavedAt', 'publication']) assert.equal(guest.data.data[key], undefined);
    assert.equal(JSON.stringify(guest.data).includes('PRIVATE SECRET MARKER'), false);
    const page = await owner.request('/api/events?limit=2');
    assert.equal(page.status, 200); assert.ok(page.data.data.items.length <= 2);
    assert.equal((await other.request('/api/events?limit=2')).data.data.items.length, 0);
    assert.equal((await owner.request('/api/events?owner=' + other.ownerId)).status, 400);
  });
  await check('AT-08', 'real HTTP guest attendance/decline and owner-only RSVP associations survive publication updates', async () => {
    const event = await create();
    const first = (await publish(event)).data.data;
    const guest = agent();
    for (const payload of [{ guestName: 'Synthetic guest', status: 'attending', guestCount: 2 },
      { guestName: 'Synthetic decline', status: 'not-attending', guestCount: 0 }]) {
      assert.equal((await guest.request(route(event) + '/rsvps', 'POST', payload)).status, 201);
    }
    for (const count of [0, -1, 1.5, '2', null]) {
      assert.equal((await guest.request(route(event) + '/rsvps', 'POST', { guestName: 'Invalid', status: 'attending', guestCount: count })).status, 400);
    }
    const saved = (await save(first, { title: 'New draft with same RSVP identity' })).data.data;
    const fenced = (await fence(saved)).data.data;
    assert.equal((await publish(fenced)).status, 200);
    const responses = await owner.request(route(event) + '/rsvps');
    assert.equal(responses.status, 200);
    assert.equal(responses.data.data.length, 2);
    assert.equal((await other.request(route(event) + '/rsvps')).status, 404);
    assert.equal(await db.collection('rsvps').countDocuments({ event: new ObjectId(event._id) }), 2);
  });
  for (const kind of ['save', 'publish', 'fence']) {
    await check('AT-09', `lost real HTTP response after committed ${kind} does not replay or corrupt state`, async () => {
      const event = await create();
      const endpoint = route(event) + (kind === 'publish' ? '/publish' : kind === 'fence' ? '/revision-fence' : '');
      dropResponse = { path: endpoint, method: kind === 'fence' ? 'POST' : 'PUT' };
      await assert.rejects(kind === 'save' ? save(event, { venue: 'Committed but response lost' }) : kind === 'publish' ? publish(event) : fence(event));
      const after = await raw(event._id);
      assert.equal(after.writeRevision.toString(), '1');
      const current = (await owner.request(route(event))).data.data;
      assert.equal(current.contentTag, contentTag(after));
      assert.equal((await fence(event)).status, 409);
      assert.equal((await raw(event._id)).writeRevision.toString(), '1');
    });
  }

  const report = { database: db.databaseName, mongoVersion: (await db.admin().command({ buildInfo: 1 })).version,
    mongooseVersion: mongoose.version, driverVersion: require('mongodb/package.json').version,
    mongooseDriverVersion: require('node:module').createRequire(require.resolve('mongoose'))('mongodb/package.json').version,
    isolation: { host: '127.0.0.1', port: 37147, ttlCleanup: false, reusedCollections: false, drops: false },
    results, pass: results.filter(item => item.status === 'PASS').length, fail: results.filter(item => item.status === 'FAIL').length };
  fs.writeFileSync(path.join(reportDir, 'real-mongo-results.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ pass: report.pass, fail: report.fail }));
  if (report.fail) process.exitCode = 1;
  if (process.argv.includes('--serve')) {
    // Manual browser fault injection only, on this guarded synthetic database.
    // Hold one insert before MongoDB so a later reserved-ID continuation can race it.
    let heldEventId = null;
    let releaseInsert = null;
    const nativeInsert = Event.collection.insertOne.bind(Event.collection);
    Event.collection.insertOne = async (...args) => {
      if (heldEventId === String(args[0]._id)) {
        heldEventId = null;
        console.log('Synthetic first Event insert held before MongoDB');
        await new Promise(resolve => { releaseInsert = resolve; });
      }
      return nativeInsert(...args);
    };
    fs.writeFileSync(path.join(reportDir, 'isolated-browser-environment.json'), JSON.stringify({ database: db.databaseName,
      api: address, client: origin, syntheticPassword: password, failures: report.fail }, null, 2));
    console.log('Isolated test API ready on 127.0.0.1:38149; send stop on stdin to close.');
    await new Promise(resolve => {
      process.stdin.setEncoding('utf8'); process.stdin.resume();
      process.stdin.on('data', async value => {
        for (const line of value.trim().split('\n')) {
          if (line === 'stop') { releaseBrowserResponse?.(); releaseInsert?.(); resolve(); continue; }
          try {
            const command = JSON.parse(line);
            if (command.action === 'release') {
              releaseBrowserResponse?.(); releaseBrowserResponse = null;
              releaseInsert?.(); releaseInsert = null;
            } else if (command.action === 'hold-next-create' && /^[a-f0-9]{24}$/.test(command.eventId)) {
              heldEventId = command.eventId;
            } else if (command.action === 'expire-sessions') {
              await db.collection('vento_sessions').updateMany({}, { $set: { expires: new Date(0) } });
            } else if (command.action === 'activity-counts' && (process.argv.includes('--m606') || process.argv.includes('--m7'))) {
              console.log(JSON.stringify({ activityRequests: Object.fromEntries(activityRequests), observedAt: new Date().toISOString() }));
            } else if (/^\/api\/(events|auth|draft-recovery)(\/|$)/.test(command.path) && ['GET', 'PUT', 'POST'].includes(command.method)) {
              if (command.delayMs !== undefined && (!Number.isInteger(command.delayMs) || command.delayMs < 1 || command.delayMs > 10000)) throw new Error('Invalid synthetic response delay');
              if (command.mode === 'disconnect-after') dropResponse = command;
              else if (['disconnect-before', 'delay-response'].includes(command.mode)) browserFault = command;
              else throw new Error('Unknown fault mode');
            } else throw new Error('Invalid control command');
            console.log('Browser control acknowledged: ' + (command.action || command.mode));
          } catch (error) { console.log('Browser control rejected: ' + error.message); }
        }
      });
    });
    process.stdin.pause();
  }
}

main().catch(error => {
  console.error(`Isolated integration setup failed: ${error.name}: ${error.message.slice(0, 500)}`);
  process.exitCode = 1;
}).finally(async () => {
  server?.closeAllConnections();
  if (server) await new Promise(resolve => server.close(resolve));
  await mongoose.disconnect();
});
