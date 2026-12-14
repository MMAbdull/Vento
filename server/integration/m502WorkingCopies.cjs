// Explicit opt-in, synthetic local database only. No dotenv, defaults, drops or cleanup.
const assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { approvedUri } = require('./m4Guard.cjs');
const uri = approvedUri(process.env.VENTO_M502_TEST_URI);
if (!/^mongodb:\/\/127\.0\.0\.1:37147\/vento_m4_m502_20261204_[a-f0-9]+$/.test(uri)) {
  throw new Error('Explicit fresh M5-02 synthetic target required');
}

const mongoose = require('mongoose');
const { ObjectId, Long, BSON } = mongoose.mongo;
const { createApp } = require('../app');
const version = require('../utils/draftRecoveryVersion');
const repository = require('../repositories/draftRecoveryRepository');
const lifecycleWrites = require('../repositories/draftLifecycleRepository');
const Event = require('../models/Event');
const DraftRecovery = require('../models/DraftRecovery');
const origin = 'http://127.0.0.1:38152';
let server, address, db, owner, other, copy, published, eventBefore, rsvpBefore;
let passed = 0;

async function check(name, operation) {
  await operation();
  passed++;
  console.log(`PASS ${String(passed).padStart(2, '0')} ${name}`);
}

function agent() {
  const cookies = new Map();
  return {
    csrf: '', id: '',
    async request(path, method = 'GET', body, headers = {}) {
      const response = await fetch(address + path, { method, headers: {
        Origin: origin, Cookie: [...cookies].map(([key, value]) => `${key}=${value}`).join('; '),
        ...(method === 'GET' ? {} : { 'Content-Type': 'application/json', 'X-CSRF-Token': this.csrf }), ...headers,
      }, body: method === 'GET' ? undefined : JSON.stringify(body ?? {}) });
      for (const cookie of response.headers.getSetCookie()) {
        const pair = cookie.split(';')[0]; const index = pair.indexOf('=');
        cookies.set(pair.slice(0, index), pair.slice(index + 1));
      }
      const data = await response.json();
      if (data.csrfToken) this.csrf = data.csrfToken;
      return { status: response.status, data };
    },
    async register(email) {
      this.email = email;
      this.password = randomBytes(24).toString('hex');
      assert.equal((await this.request('/api/auth/csrf')).status, 200);
      const response = await this.request('/api/auth/register', 'POST', {
        name: 'Synthetic M502', email, password: this.password,
      });
      assert.equal(response.status, 201);
      this.id = response.data.user.id;
    },
  };
}

const path = item => `/api/draft-recovery/${item.id}`;
const open = body => owner.request('/api/draft-recovery/open', 'POST', body);
const update = (item, title) => owner.request(path(item), 'PUT', {
  fields: { ...item.fields, title }, expectedContentTag: item.contentTag,
});
const fence = item => owner.request(path(item) + '/revision-fence', 'POST', { expectedContentTag: item.contentTag });
const raw = item => DraftRecovery.collection.findOne({ _id: item.id }, { promoteLongs: false });
const bytes = value => BSON.serialize(value);

// Both HTTP requests complete their service reads before native conditional writes are released.
async function race(names, first, second) {
  let arrivals = 0, release;
  const gate = new Promise(resolve => { release = resolve; });
  const timeout = setTimeout(() => release(), 5000);
  const originals = new Map();
  for (const name of new Set(names)) {
    const target = name === 'activity' ? lifecycleWrites : repository;
    const method = name === 'activity' ? 'activityCopy' : name;
    originals.set(name, { target, method, run: target[method] });
    target[method] = async (...args) => {
      if (++arrivals === 2) release();
      await gate;
      return originals.get(name).run(...args);
    };
  }
  try {
    const results = await Promise.all([first(), second()]);
    assert.equal(arrivals, 2, 'Both requests must reach their native conditional write');
    assert.deepEqual(results.map(result => result.status).sort(), [200, 409]);
    return results.find(result => result.status === 200).data.data;
  } finally {
    clearTimeout(timeout);
    for (const { target, method, run } of originals.values()) target[method] = run;
  }
}

async function main() {
  await mongoose.connect(uri, { autoIndex: false, autoCreate: false, serverSelectionTimeoutMS: 2000 });
  db = mongoose.connection.db;
  const startup = await db.admin().command({ getCmdLineOpts: 1 });
  assert.equal(startup.parsed.net.bindIp, '127.0.0.1');
  assert.equal(startup.parsed.net.port, 37147);
  assert.equal((await db.admin().command({ getParameter: 1, ttlMonitorEnabled: 1 })).ttlMonitorEnabled, false);
  assert.deepEqual(await db.listCollections().toArray(), [], 'Refusing to mutate a reused database');
  console.log(`ISOLATION VERIFIED ${uri}; loopback only; TTL off; empty database; no cleanup`);

  const app = createApp({ client: mongoose.connection.getClient(), dbName: db.databaseName,
    secret: randomBytes(48).toString('hex'), origins: [origin], production: false });
  server = app.listen(38151, '127.0.0.1'); await once(server, 'listening');
  address = 'http://127.0.0.1:38151';
  owner = agent(); other = agent();
  await owner.register('m502-owner-a@example.test'); await other.register('m502-owner-b@example.test');

  await check('duplicate initialization has one record and one reserved Event identity', async () => {
    const body = { workspaceKey: randomUUID() };
    const results = await Promise.all([open(body), open(body)]);
    assert.deepEqual(results.map(result => result.status).sort(), [200, 201]);
    copy = results[0].data.data;
    assert.equal(copy.id, results[1].data.data.id);
    assert.equal(copy.eventId, results[1].data.data.eventId);
    assert.equal(await DraftRecovery.collection.countDocuments({ _id: copy.id }), 1);
    assert.equal(await Event.collection.countDocuments({ _id: new ObjectId(copy.eventId) }), 0);
  });

  await check('two same-tag updates have exactly one MongoDB winner and authoritative returned tag', async () => {
    copy = await race(['updateFields'], () => update(copy, 'Contender A'), () => update(copy, 'Contender B'));
    const stored = await raw(copy);
    assert.equal(stored.writeRevision.toString(), '1');
    assert.equal(version.contentTag(stored), copy.contentTag);
    assert.equal(stored.fields.title, copy.fields.title);
  });

  await check('update versus fence has one winner, and stale requests cannot replay', async () => {
    const stale = copy;
    copy = await race(['updateFields', 'fence'], () => update(copy, 'Race update'), () => fence(copy));
    assert.equal((await update(stale, 'Delayed update')).status, 409);
    assert.equal((await fence(stale)).status, 409);
  });

  await check('two same-tag fences have exactly one winner', async () => {
    copy = await race(['fence'], () => fence(copy), () => fence(copy));
    assert.equal(version.contentTag(await raw(copy)), copy.contentTag);
  });

  await check('fence changes only writeRevision, preserving all other BSON fields exactly', async () => {
    const before = await raw(copy);
    const result = await fence(copy); assert.equal(result.status, 200); copy = result.data.data;
    assert.deepEqual(bytes(await raw(copy)), bytes({ ...before, writeRevision: before.writeRevision.add(Long.ONE) }));
  });

  await check('incomplete Arabic/English content persists without creating an Event', async () => {
    const fields = { ...copy.fields, eventType: '', title: 'مسودة غير مكتملة', date: '', time: '', venue: '', language: 'ar' };
    const response = await owner.request(path(copy), 'PUT', { fields, expectedContentTag: copy.contentTag });
    assert.equal(response.status, 200); copy = response.data.data;
    assert.deepEqual((await owner.request(path(copy))).data.data.fields, fields);
    assert.equal(await Event.collection.countDocuments({ _id: new ObjectId(copy.eventId) }), 0);
    assert.equal((await raw(copy)).lastMeaningfulActivityAt, null);
  });

  await check('missing, malformed, out-of-domain and stale preconditions have precise statuses', async () => {
    assert.equal((await owner.request(path(copy), 'PUT', { fields: copy.fields })).status, 428);
    for (const expectedContentTag of ['bad', copy.contentTag.replace('dr1:', 'v2:'), copy.contentTag.replace(/:\d+:/, ':9223372036854775808:')]) {
      assert.equal((await owner.request(path(copy) + '/revision-fence', 'POST', { expectedContentTag })).status, 400);
    }
  });

  await check('owner B and guests cannot read, mutate, fence or list owner A content', async () => {
    assert.equal((await agent().request(path(copy))).status, 401);
    assert.equal((await other.request(path(copy))).status, 404);
    assert.equal((await other.request(path(copy), 'PUT', { fields: copy.fields, expectedContentTag: copy.contentTag })).status, 404);
    assert.equal((await other.request(path(copy) + '/revision-fence', 'POST', { expectedContentTag: copy.contentTag })).status, 404);
    assert.deepEqual((await other.request('/api/draft-recovery')).data.data.items, []);
  });

  await check('Origin, CSRF, strict allowlists and UTF-8 request limits prevent writes', async () => {
    const before = bytes(await raw(copy));
    assert.equal((await owner.request(path(copy) + '/revision-fence', 'POST', { expectedContentTag: copy.contentTag }, { 'X-CSRF-Token': 'bad' })).status, 403);
    assert.equal((await owner.request(path(copy) + '/revision-fence', 'POST', { expectedContentTag: copy.contentTag }, { Origin: 'https://foreign.example' })).status, 403);
    assert.equal((await open({ workspaceKey: randomUUID(), owner: other.id })).status, 400);
    assert.equal((await owner.request(path(copy), 'PUT', { fields: copy.fields, expectedContentTag: copy.contentTag, manualBaseline: {} })).status, 400);
    assert.equal((await owner.request(path(copy), 'PUT', { fields: { ...copy.fields, message: '🌷'.repeat(10000) }, expectedContentTag: copy.contentTag })).status, 413);
    assert.deepEqual(bytes(await raw(copy)), before);
  });

  await check('existing Event baseline is server-owned and duplicate opens never replace working edits', async () => {
    const response = await owner.request('/api/events', 'POST', { eventType: 'corporate', title: 'Confirmed private Event',
      date: '2027-04-02', time: '18:00', venue: 'Synthetic hall', message: 'Manual content', language: 'en', theme: 'classic-rose' });
    assert.equal(response.status, 201);
    const event = response.data.data;
    const publish = await owner.request(`/api/events/${event._id}/publish`, 'PUT', { expectedContentTag: event.contentTag });
    assert.equal(publish.status, 200); published = publish.data.data;
    eventBefore = await Event.collection.findOne({ _id: new ObjectId(event._id) }, { promoteLongs: false });
    const rsvp = { _id: new ObjectId(), event: new ObjectId(event._id), guestName: 'Synthetic RSVP',
      status: 'not-attending', guestCount: 0, message: '' };
    await db.collection('rsvps').insertOne(rsvp); rsvpBefore = bytes(rsvp);
    const opens = await Promise.all([open({ eventId: event._id }), open({ eventId: event._id })]);
    assert.deepEqual(opens.map(item => item.status).sort(), [200, 201]);
    let item = opens[0].data.data;
    assert.equal(item.manualBaseline.contentTag, published.contentTag);
    assert.equal(item.fields.title, 'Confirmed private Event');
    item = (await update(item, 'Working progress only')).data.data;
    assert.equal((await open({ eventId: event._id })).data.data.contentTag, item.contentTag);
    assert.equal((await other.request('/api/draft-recovery/open', 'POST', { eventId: event._id })).status, 404);
    assert.equal((await fence(item)).status, 200);
  });

  await check('all working-copy operations leave Event, frozen snapshot, URL and RSVP BSON unchanged', async () => {
    assert.deepEqual(bytes(await Event.collection.findOne({ _id: eventBefore._id }, { promoteLongs: false })), bytes(eventBefore));
    assert.deepEqual(bytes(await db.collection('rsvps').findOne({ event: eventBefore._id })), rsvpBefore);
    const publicResult = await agent().request(`/api/events/slug/${published.slug}`);
    assert.equal(publicResult.status, 200);
    assert.equal(publicResult.data.data.title, 'Confirmed private Event');
    assert.equal(publicResult.data.data.contentTag, undefined);
    assert.equal(publicResult.data.data.manualBaseline, undefined);
  });

  await check('owner pagination is bounded and summaries omit baselines, messages and credentials', async () => {
    for (let index = 0; index < 3; index++) assert.equal((await open({ workspaceKey: randomUUID() })).status, 201);
    const seen = new Set(); let cursor = null;
    do {
      const response = await owner.request('/api/draft-recovery?limit=2' + (cursor ? `&cursor=${cursor}` : ''));
      assert.equal(response.status, 200); assert.ok(response.data.data.items.length <= 2);
      for (const item of response.data.data.items) {
        assert.equal(seen.has(item.id), false); seen.add(item.id);
        for (const key of ['owner', 'fields', 'manualBaseline', 'contentTag', 'message', 'saveIntent']) assert.equal(item[key], undefined);
      }
      cursor = response.data.data.nextCursor;
    } while (cursor);
    assert.equal(seen.size, await DraftRecovery.collection.countDocuments({ owner: new ObjectId(owner.id) }));
    assert.equal((await owner.request('/api/draft-recovery?limit=51')).status, 400);
  });

  await check('M5-07 fresh authenticated session can discover and restore never-saved progress', async () => {
    let item = (await open({ workspaceKey: randomUUID() })).data.data;
    item = (await update(item, 'M507 acknowledged unfinished progress')).data.data;
    const nextSession = agent();
    await nextSession.request('/api/auth/csrf');
    assert.equal((await nextSession.request('/api/auth/login', 'POST', { email: owner.email, password: owner.password })).status, 200);
    assert.deepEqual((await nextSession.request(path(item))).data.data.fields, item.fields);
    assert.equal((await nextSession.request('/api/draft-recovery?limit=50')).data.data.ownerId, owner.id);
    await nextSession.request('/api/auth/logout', 'POST');
    // A separate synthetic account cannot discover or load it.
    await nextSession.register('m507-isolation@example.test');
    assert.equal((await nextSession.request(path(item))).status, 404);
    assert.deepEqual((await nextSession.request('/api/draft-recovery')).data.data.items, []);
    const listing = (await owner.request('/api/draft-recovery?limit=50')).data.data;
    assert.equal(listing.ownerId, owner.id);
    assert.equal(listing.items.find(row => row.id === item.id).manuallySaved, false);
    assert.equal(listing.items.find(row => row.id === item.id).hasProgress, true);
    assert.deepEqual((await owner.request(path(item))).data.data.fields, item.fields);
    assert.equal(await Event.collection.countDocuments({ _id: new ObjectId(item.eventId) }), 0);
  });

  await check('M5-07 explicit activity advances only its metadata and native BSON revision', async () => {
    let item = (await open({ workspaceKey: randomUUID() })).data.data;
    const before = await raw(item);
    item = (await owner.request(path(item) + '/activity', 'POST', { expectedContentTag: item.contentTag })).data.data;
    assert.equal(version.contentTag(await raw(item)), item.contentTag);
    assert.deepEqual(bytes(await raw(item)), bytes({ ...before, writeRevision: Long.ONE,
      lastMeaningfulActivityAt: new Date(item.lastMeaningfulActivityAt) }));
    const unchanged = bytes(await raw(item));
    await owner.request(path(item));
    await owner.request('/api/draft-recovery');
    assert.equal((await owner.request(path(item) + '/activity', 'POST', { expectedContentTag: item.contentTag })).data.data.contentTag, item.contentTag);
    assert.deepEqual(bytes(await raw(item)), unchanged);
  });

  await check('M5-07 activity versus two-tab preservation is a native conditional race', async () => {
    const item = (await open({ workspaceKey: randomUUID() })).data.data;
    const winner = await race(['activity', 'updateFields'],
      () => owner.request(path(item) + '/activity', 'POST', { expectedContentTag: item.contentTag }),
      () => update(item, 'Other tab content'));
    assert.equal(version.contentTag(await raw(item)), winner.contentTag);
    assert.equal(winner.writeRevision, '1');
  });

  await check('missing/null/int/string/negative BSON revisions fail closed without repair writes', async () => {
    for (const bad of [undefined, null, 0, '0', Long.NEG_ONE]) {
      const item = (await open({ workspaceKey: randomUUID() })).data.data;
      const mutation = bad === undefined ? { $unset: { writeRevision: '' } } : { $set: { writeRevision: bad } };
      await DraftRecovery.collection.updateOne({ _id: item.id }, mutation);
      const before = bytes(await raw(item));
      assert.equal((await owner.request(path(item))).status, 503);
      assert.equal((await fence(item)).status, 503);
      assert.deepEqual(bytes(await raw(item)), before);
    }
  });

  await check('signed Int64 upper boundaries increment exactly and reject exhausted writes/fences', async () => {
    let item = (await open({ workspaceKey: randomUUID() })).data.data;
    await DraftRecovery.collection.updateOne({ _id: item.id }, { $set: { writeRevision: Long.MAX_VALUE.subtract(Long.fromInt(2)) } });
    item = (await owner.request(path(item))).data.data;
    item = (await fence(item)).data.data;
    assert.equal(item.writeRevision, '9223372036854775806');
    assert.equal((await fence(item)).status, 503);
    const response = await update(item, 'Final legal revision'); assert.equal(response.status, 200); item = response.data.data;
    assert.equal(item.writeRevision, '9223372036854775807');
    assert.equal((await raw(item)).writeRevision._bsontype, 'Long');
    assert.equal((await update(item, 'Overflow forbidden')).status, 503);
    assert.equal((await fence(item)).status, 503);
  });

  await check('exact guarded BSON rejects a same-revision out-of-protocol modification', async () => {
    const item = (await open({ workspaceKey: randomUUID() })).data.data;
    const stale = await raw(item);
    await DraftRecovery.collection.updateOne({ _id: item.id }, { $set: { 'fields.title': 'External write' } });
    await assert.rejects(repository.fence(stale, owner.id), error => error.statusCode === 409);
    assert.equal((await raw(item)).writeRevision.toString(), '0');
  });

  console.log(`RESULT ${passed}/${passed} real MongoDB checks passed; synthetic records retained; no browser UI tested`);
}

main().catch(error => { console.error('FAIL', error); process.exitCode = 1; }).finally(async () => {
  if (server) {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
  await mongoose.disconnect();
});
