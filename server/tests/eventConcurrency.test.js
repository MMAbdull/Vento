const assert = require('node:assert/strict');
const { test, beforeEach, afterEach } = require('node:test');
const Event = require('../models/Event');
const { Long, ObjectId } = require('mongoose').mongo;
const repo = require('../repositories/eventRepository');
const service = require('../services/eventService');
const { contentTag, eventDTO } = require('../utils/eventVersion');
const { EventCollectionDouble, clone } = require('../testSupport/eventCollection');

const owner = new ObjectId('0123456789abcdef01234567');
const id = new ObjectId('1123456789abcdef01234567');
const frozen = new Date('2026-11-26T12:00:00.000Z');
const fields = { eventType: 'wedding', title: 'A', date: new Date('2027-01-01'), time: '18:00', venue: 'Garden', message: '', language: 'en', theme: 'classic-rose' };
let collection;
const original = {};
beforeEach(() => {
  collection = new EventCollectionDouble([{ ...fields, _id: id, owner, status: 'draft', createdAt: frozen, updatedAt: frozen, writeRevision: Long.ZERO }]);
  for (const method of ['findOne', 'findOneAndUpdate', 'insertOne', 'find']) {
    original[method] = Event.collection[method];
    Event.collection[method] = collection[method].bind(collection);
  }
});
afterEach(() => { Object.assign(Event.collection, original); });

async function read() { return repo.findOwnedEventById(String(id), String(owner)); }

test('M4 modeled concurrent saves with one expected revision have one winner, including identical/frozen writes', async () => {
  const raw = await read();
  const outcomes = await Promise.allSettled([
    repo.conditionalWrite(raw, String(owner), { title: 'A' }, frozen),
    repo.conditionalWrite(raw, String(owner), { title: 'A' }, frozen),
  ]);
  assert.equal(outcomes.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(outcomes.find(result => result.status === 'rejected').reason.statusCode, 409);
  assert.equal(collection.writes, 1);
  assert.equal(collection.rows[0].writeRevision.toString(), '1');
  assert.deepEqual(collection.rows[0].updatedAt, frozen);
  assert.equal(collection.lastOperation.options.promoteLongs, false);
  assert.equal(collection.lastOperation.options.upsert, false);
});

test('M4 modeled save versus publish race cannot both mutate the same version', async () => {
  const tag = contentTag(await read());
  const outcomes = await Promise.allSettled([
    service.updateOwnedEvent(String(id), String(owner), { title: 'Changed' }, tag),
    service.publishOwnedEvent(String(id), String(owner), tag),
  ]);
  assert.equal(outcomes.filter(item => item.status === 'fulfilled').length, 1);
  assert.equal(collection.writes, 1);
});

test('M4 ABA content and timestamp restoration does not restore the old tag', async () => {
  const first = await read();
  const second = await repo.conditionalWrite(first, String(owner), { title: 'B' }, frozen);
  const third = await repo.conditionalWrite(second, String(owner), { title: 'A' }, frozen);
  assert.equal(third.writeRevision.toString(), '2');
  assert.notEqual(contentTag(first), contentTag(third));
  await assert.rejects(repo.conditionalWrite(first, String(owner), { title: 'C' }, frozen), { statusCode: 409 });
});

test('M4 legacy missing revision lazily increments once without read writes or backfill', async () => {
  delete collection.rows[0].writeRevision;
  const raw = await read();
  assert.match(contentTag(raw), /:missing:/);
  assert.equal(collection.writes, 0);
  const outcomes = await Promise.allSettled([repo.conditionalWrite(raw, String(owner), {}, frozen), repo.conditionalWrite(raw, String(owner), {}, frozen)]);
  assert.equal(outcomes.filter(item => item.status === 'fulfilled').length, 1);
  assert.equal(collection.rows[0].writeRevision.toString(), '1');
});

for (const value of [null, 0, Long.NEG_ONE, Long.MAX_VALUE]) {
  test(`M4 invalid/exhausted revision ${String(value)} fails closed`, async () => {
    collection.rows[0].writeRevision = value;
    await assert.rejects(repo.conditionalWrite(await read(), String(owner), {}, frozen), { statusCode: 503 });
    assert.equal(collection.writes, 0);
  });
}

for (const field of ['message', 'slug', 'updatedAt']) {
  test(`M4 exact ${field} presence/null/type guards catch unversioned intervening changes`, async () => {
    delete collection.rows[0][field];
    const absent = await read();
    collection.rows[0][field] = null;
    assert.notEqual(contentTag(absent), contentTag(await read()));
    await assert.rejects(repo.conditionalWrite(absent, String(owner), {}, frozen), { statusCode: 409 });
    const explicitNull = await read();
    collection.rows[0][field] = field === 'updatedAt' ? frozen : '';
    await assert.rejects(repo.conditionalWrite(explicitNull, String(owner), {}, frozen), { statusCode: 409 });
  });
}

test('M4 full schema validation precedes native updates and leaves invalid requests unwritten', async () => {
  const raw = await read();
  await assert.rejects(repo.updateOwnedEvent(raw, String(owner), { title: ' ', date: null }), { statusCode: 400 });
  await assert.rejects(repo.updateOwnedEvent(raw, String(owner), { eventType: 'invalid' }), { statusCode: 400 });
  assert.equal(collection.writes, 0);
});

test('M4 tag and canonical saved values come from returned post-image, not request or later read', async () => {
  const before = await read();
  const updated = await service.updateOwnedEvent(String(id), String(owner), { title: '  Trimmed  ' }, contentTag(before));
  const stored = await read();
  assert.equal(updated.title, 'Trimmed');
  assert.equal(updated.writeRevision, '1');
  assert.equal(updated.contentTag, contentTag(stored));
  await repo.conditionalWrite(stored, String(owner), { title: 'Later' }, frozen);
  assert.notEqual(updated.contentTag, contentTag(await read()));
  assert.equal(updated.title, 'Trimmed');
});

test('M4 stable slug survives title edits and repeated publication with matching tag', async () => {
  const published = await service.publishOwnedEvent(String(id), String(owner), contentTag(await read()));
  const slug = published.slug;
  const edited = await service.updateOwnedEvent(String(id), String(owner), { title: 'New title' }, published.contentTag);
  assert.equal(edited.slug, slug);
  const writes = collection.writes;
  const again = await service.publishOwnedEvent(String(id), String(owner), edited.contentTag);
  assert.equal(again.slug, slug);
  assert.equal(collection.writes, writes + 1);
  const unchanged = await service.publishOwnedEvent(String(id), String(owner), again.contentTag);
  assert.equal(unchanged.contentTag, again.contentTag);
  assert.equal(collection.writes, writes + 1);
});

test('M4 preconditions and ownership fail before a write', async () => {
  await assert.rejects(service.updateOwnedEvent(String(id), String(owner), {}, undefined), { statusCode: 428 });
  await assert.rejects(service.updateOwnedEvent(String(id), String(owner), {}, 'wrong'), { statusCode: 400 });
  const stale = contentTag(await read());
  await repo.conditionalWrite(await read(), String(owner), {}, frozen);
  await assert.rejects(service.publishOwnedEvent(String(id), String(owner), stale), { statusCode: 409 });
  await assert.rejects(service.publishOwnedEvent(String(id), String(new ObjectId()), stale), { statusCode: 404 });
  assert.equal(collection.writes, 1);
});

test('M4 owner listing projects safe fields, validates paging and isolates owners', async () => {
  collection.rows.push({ ...clone(collection.rows[0]), _id: new ObjectId('2123456789abcdef01234567') });
  collection.rows.push({ ...clone(collection.rows[0]), _id: new ObjectId(), owner: new ObjectId() });
  const first = await service.listOwnedEvents(String(owner), { limit: '1' });
  const second = await service.listOwnedEvents(String(owner), { limit: '1', cursor: first.nextCursor });
  assert.equal(first.items.length, 1); assert.equal(second.items.length, 1);
  assert.notEqual(first.items[0]._id, second.items[0]._id);
  for (const item of [...first.items, ...second.items]) {
    assert.equal(item.owner, undefined); assert.equal(item.message, undefined); assert.equal(item.contentTag, undefined);
  }
  for (const query of [{ limit: '51' }, { owner: String(owner) }, { cursor: 'bad' }, { limit: ['1'] }]) {
    await assert.rejects(service.listOwnedEvents(String(owner), query), { statusCode: 400 });
  }
});

test('M4 new creation initializes BSON Long zero and safe private/public representations', async () => {
  const raw = await repo.createEvent({ ...fields, owner });
  assert.ok(Long.isLong(raw.writeRevision));
  assert.equal(raw.writeRevision.toString(), '0');
  assert.equal(eventDTO(raw).writeRevision, '0');
  assert.throws(() => eventDTO(raw, false), { statusCode: 404 });
});

test('M4 dates compare exact stored milliseconds and creation supports missing/null optional message', async () => {
  const raw = await read();
  collection.rows[0].date = new Date(raw.date.getTime() + 1);
  await assert.rejects(repo.conditionalWrite(raw, String(owner), {}, frozen), { statusCode: 409 });
  const { message, ...withoutMessage } = fields;
  void message;
  const absent = await repo.createEvent({ ...withoutMessage, owner });
  const explicitNull = await repo.createEvent({ ...withoutMessage, owner, message: null });
  assert.ok(contentTag(absent)); assert.ok(contentTag(explicitNull));
  assert.equal(Object.hasOwn(absent, 'message'), false);
  assert.equal(explicitNull.message, null);
});

test('M4 does not claim detection of out-of-band ABA that restores revision and all guarded values', async () => {
  const originalTag = contentTag(await read());
  collection.rows[0].title = 'Out-of-band B';
  collection.rows[0].title = 'A';
  assert.equal(contentTag(await read()), originalTag);
});

test('M4 invalid published URLs, deleted states and invalid publication fields fail without writes', async () => {
  collection.rows[0].status = 'published';
  await assert.rejects(service.publishOwnedEvent(String(id), String(owner), contentTag(await read())), { statusCode: 409 });
  collection.rows[0].status = 'deleted';
  await assert.rejects(service.publishOwnedEvent(String(id), String(owner), contentTag(await read())), { statusCode: 409 });
  collection.rows[0].status = 'draft';
  collection.rows[0].title = '';
  await assert.rejects(service.publishOwnedEvent(String(id), String(owner), contentTag(await read())), { statusCode: 400 });
  assert.equal(collection.writes, 0);
});


test('frozen publication: private saves never leak content; explicit updates preserve identity and slug', async () => {
  const first = await service.publishOwnedEvent(String(id), String(owner), contentTag(await read()));
  const originalPublic = await service.findEventBySlug(first.slug);
  const snapshot = clone(collection.rows[0].publishedSnapshot);
  const saved = await service.updateOwnedEvent(String(id), String(owner), { title: 'Private secret', venue: 'Private venue', language: 'ar', eventType: 'birthday' }, first.contentTag);
  assert.deepEqual(collection.rows[0].publishedSnapshot, snapshot);
  assert.deepEqual(await service.findEventBySlug(first.slug), originalPublic);
  assert.equal(saved.publication.hasUnpublishedChanges, true);
  assert.equal(saved.publication.eventType, 'wedding');
  assert.ok(saved.draftSavedAt);
  const published = await service.publishOwnedEvent(String(id), String(owner), saved.contentTag);
  assert.equal(published.title, saved.title);
  assert.equal(published.slug, first.slug);
  assert.equal(published._id, String(id));
  assert.equal(published.publication.hasUnpublishedChanges, false);
  const visible = await service.findEventBySlug(first.slug);
  assert.equal(visible.title, 'Private secret');
  for (const key of ['owner', 'contentTag', 'writeRevision', 'publishedSnapshot', 'draftSavedAt', 'publication']) assert.equal(visible[key], undefined);
  assert.equal(String((await repo.findPublishedEventById(String(id)))._id), String(id));
});

test('frozen publication: legacy reads are write-free and first private save freezes previous content atomically', async () => {
  Object.assign(collection.rows[0], { status: 'published', slug: 'legacy-link' });
  delete collection.rows[0].writeRevision;
  const visible = await service.findEventBySlug('legacy-link');
  assert.equal(collection.writes, 0);
  const tag = contentTag(await read());
  const outcomes = await Promise.allSettled([
    service.updateOwnedEvent(String(id), String(owner), { title: 'Private A' }, tag),
    service.updateOwnedEvent(String(id), String(owner), { title: 'Private B' }, tag),
  ]);
  assert.equal(outcomes.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(collection.writes, 1);
  assert.deepEqual(await service.findEventBySlug('legacy-link'), visible);
  assert.equal(collection.rows[0].publishedSnapshot.publishedAt, null);
  assert.equal(collection.rows[0].publishedSnapshot.sourceWriteRevision, null);
  assert.equal(collection.rows[0].writeRevision.toString(), '1');
});

test('frozen publication: explicit legacy publication establishes representation without inventing history', async () => {
  Object.assign(collection.rows[0], { status: 'published', slug: 'legacy-link' });
  const result = await service.publishOwnedEvent(String(id), String(owner), contentTag(await read()));
  assert.equal(result.slug, 'legacy-link');
  assert.equal(collection.rows[0].contentModelVersion, 2);
  assert.ok(collection.rows[0].publishedSnapshot.publishedAt instanceof Date);
  assert.equal(collection.rows[0].publishedSnapshot.sourceWriteRevision, '0');
});

for (const representation of [
  { contentModelVersion: 2 },
  { contentModelVersion: 2, publishedSnapshot: null },
  { contentModelVersion: 2, publishedSnapshot: {} },
  { contentModelVersion: 2, publishedSnapshot: { fields } },
  { contentModelVersion: 3, publishedSnapshot: null },
  { publishedSnapshot: null },
]) {
  test('frozen publication: malformed representation fails closed ' + JSON.stringify(representation), async () => {
    Object.assign(collection.rows[0], { status: 'published', slug: 'safe-link', title: 'PRIVATE NEVER RETURN', ...representation });
    await assert.rejects(service.findEventBySlug('safe-link'), { statusCode: 503 });
    await assert.rejects(service.updateOwnedEvent(String(id), String(owner), { title: 'Other' }, contentTag(await read())));
    await assert.rejects(service.publishOwnedEvent(String(id), String(owner), contentTag(await read())));
    assert.equal(await repo.findPublishedEventById(String(id)), null);
    assert.equal(collection.writes, 0);
  });
}

test('frozen publication: same expected publication revision has one mutating winner', async () => {
  const tag = contentTag(await read());
  const results = await Promise.allSettled([
    service.publishOwnedEvent(String(id), String(owner), tag),
    service.publishOwnedEvent(String(id), String(owner), tag),
  ]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(collection.writes, 1);
});

test('frozen publication: failed validation and stale publication keep the published snapshot', async () => {
  const first = await service.publishOwnedEvent(String(id), String(owner), contentTag(await read()));
  const snapshot = clone(collection.rows[0].publishedSnapshot);
  await assert.rejects(service.updateOwnedEvent(String(id), String(owner), { title: '' }, first.contentTag), { statusCode: 400 });
  await service.updateOwnedEvent(String(id), String(owner), { title: 'Saved privately' }, first.contentTag);
  await assert.rejects(service.publishOwnedEvent(String(id), String(owner), first.contentTag), { statusCode: 409 });
  assert.deepEqual(collection.rows[0].publishedSnapshot, snapshot);
});

test('frozen publication: nested snapshot and representation are guarded even for unversioned interference', async () => {
  await service.publishOwnedEvent(String(id), String(owner), contentTag(await read()));
  const raw = await read();
  collection.rows[0].publishedSnapshot.fields.title = 'External edit';
  assert.notEqual(contentTag(await read()), contentTag(raw));
  await assert.rejects(repo.conditionalWrite(raw, String(owner), { title: 'Overwrite' }), { statusCode: 409 });
  const current = await read();
  collection.rows[0].contentModelVersion = 3;
  await assert.rejects(repo.conditionalWrite(current, String(owner), {}), { statusCode: 409 });
});

test('frozen publication: incompatible v1 tags require refresh and new drafts have no public content', async () => {
  const tag = contentTag(await read());
  assert.match(tag, /^v2:/);
  await assert.rejects(service.publishOwnedEvent(String(id), String(owner), tag.replace('v2:', 'v1:')), { statusCode: 409 });
  const created = await repo.createEvent({ ...fields, owner });
  assert.equal(created.contentModelVersion, 2);
  assert.equal(created.publishedSnapshot, null);
  assert.throws(() => eventDTO(created, false), { statusCode: 404 });
});


test('frozen publication: unsupported private representation and invalid legacy snapshot cannot be written', async () => {
  Object.assign(collection.rows[0], { contentModelVersion: 3, publishedSnapshot: null });
  await assert.rejects(service.updateOwnedEvent(String(id), String(owner), { title: 'Other' }, contentTag(await read())), { statusCode: 503 });
  await assert.rejects(service.publishOwnedEvent(String(id), String(owner), contentTag(await read())), { statusCode: 503 });
  delete collection.rows[0].contentModelVersion;
  delete collection.rows[0].publishedSnapshot;
  Object.assign(collection.rows[0], { status: 'published', slug: 'legacy', date: '2027-01-01' });
  await assert.rejects(service.updateOwnedEvent(String(id), String(owner), { date: new Date('2028-01-01') }, contentTag(await read())), { statusCode: 503 });
  assert.equal(collection.writes, 0);
});

test('frozen publication: save versus Publish Updates shares the same revision guard', async () => {
  const first = await service.publishOwnedEvent(String(id), String(owner), contentTag(await read()));
  const saved = await service.updateOwnedEvent(String(id), String(owner), { title: 'Saved next' }, first.contentTag);
  const results = await Promise.allSettled([
    service.publishOwnedEvent(String(id), String(owner), saved.contentTag),
    service.updateOwnedEvent(String(id), String(owner), { title: 'Concurrent edit' }, saved.contentTag),
  ]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  const result = results.find(result => result.status === 'fulfilled').value;
  assert.equal(result.contentTag, contentTag(await read()));
  assert.equal(collection.writes, 3);
});

test('frozen publication: existing RSVP references survive saves and publication updates', async () => {
  const rsvpRepository = require('../repositories/rsvpRepository');
  const rsvpService = require('../services/rsvpService');
  const originalCreate = rsvpRepository.createRSVP;
  const responses = [];
  rsvpRepository.createRSVP = async record => { responses.push(record); return record; };
  try {
    const first = await service.publishOwnedEvent(String(id), String(owner), contentTag(await read()));
    const guest = { guestName: 'Guest', status: 'attending', guestCount: 2 };
    await rsvpService.createRSVP(String(id), guest);
    const saved = await service.updateOwnedEvent(String(id), String(owner), { title: 'New private title' }, first.contentTag);
    await service.publishOwnedEvent(String(id), String(owner), saved.contentTag);
    await rsvpService.createRSVP(String(id), { ...guest, status: 'not-attending', guestCount: 0 });
    assert.equal(responses.length, 2);
    assert.ok(responses.every(record => record.event === String(id)));
    assert.equal(responses[0].guestCount, 2);
    assert.equal(collection.rows[0].slug, first.slug);
  } finally { rsvpRepository.createRSVP = originalCreate; }
});


test('MT11 fence changes only BSON revision and returns the authoritative tag without timestamps or publication changes', async () => {
  await service.publishOwnedEvent(String(id), String(owner), contentTag(await read()));
  await service.updateOwnedEvent(String(id), String(owner), { title: 'Private edits', message: null }, contentTag(await read()));
  const before = await read();
  const result = await service.fenceOwnedEvent(String(id), String(owner), contentTag(before));
  const after = await read();
  assert.deepEqual(after, { ...before, writeRevision: before.writeRevision.add(Long.ONE) });
  assert.deepEqual(collection.lastOperation.update, { $inc: { writeRevision: Long.ONE } });
  assert.equal(collection.lastOperation.options.returnDocument, 'after');
  assert.equal(result.contentTag, contentTag(after));
  assert.equal(result.writeRevision, after.writeRevision.toString());
  assert.deepEqual(await service.findEventBySlug(before.slug), eventDTO(before, false));
});

test('MT11 original save wins before fence and stale fence never retries', async () => {
  const raw = await read();
  await service.updateOwnedEvent(String(id), String(owner), { title: 'Original saved' }, contentTag(raw));
  await assert.rejects(service.fenceOwnedEvent(String(id), String(owner), contentTag(raw)), { statusCode: 409 });
  assert.equal(collection.writes, 1);
  assert.equal(collection.rows[0].title, 'Original saved');
});

test('MT11 fence wins against delayed Save and Publish filters already read by the original requests', async () => {
  const raw = await read();
  await service.fenceOwnedEvent(String(id), String(owner), contentTag(raw));
  await assert.rejects(repo.updateOwnedEvent(raw, String(owner), { title: 'Delayed' }), { statusCode: 409 });
  await assert.rejects(repo.publishOwnedEvent(raw, String(owner), 'delayed-link'), { statusCode: 409 });
  await assert.rejects(service.publishOwnedEvent(String(id), String(owner), contentTag(raw)), { statusCode: 409 });
  assert.equal(collection.writes, 1);
  assert.equal(collection.rows[0].status, 'draft');
});

test('MT11 publication wins before fence; fence cannot change or hide the winning published state', async () => {
  const tag = contentTag(await read());
  const published = await service.publishOwnedEvent(String(id), String(owner), tag);
  await assert.rejects(service.fenceOwnedEvent(String(id), String(owner), tag), { statusCode: 409 });
  assert.equal((await service.findEventBySlug(published.slug)).title, 'A');
  assert.equal(collection.writes, 1);
});

for (const competing of ['save', 'publish', 'fence']) {
  test('MT11 modeled fence versus simultaneous ' + competing + ' has one winner', async () => {
    const tag = contentTag(await read());
    const second = competing === 'save' ? () => service.updateOwnedEvent(String(id), String(owner), { title: 'Other' }, tag)
      : competing === 'publish' ? () => service.publishOwnedEvent(String(id), String(owner), tag)
        : () => service.fenceOwnedEvent(String(id), String(owner), tag);
    const results = await Promise.allSettled([service.fenceOwnedEvent(String(id), String(owner), tag), second()]);
    assert.equal(results.filter(item => item.status === 'fulfilled').length, 1);
    assert.equal(results.find(item => item.status === 'rejected').reason.statusCode, 409);
    assert.equal(collection.writes, 1);
  });
}

test('MT11 legacy absent revision becomes Long one without converting content or changing optional missing fields', async () => {
  delete collection.rows[0].writeRevision;
  delete collection.rows[0].message;
  delete collection.rows[0].updatedAt;
  Object.assign(collection.rows[0], { status: 'published', slug: 'legacy-link' });
  const raw = await read();
  const tag = contentTag(raw);
  const result = await service.fenceOwnedEvent(String(id), String(owner), tag);
  assert.equal(result.writeRevision, '1');
  assert.deepEqual(await read(), { ...raw, writeRevision: Long.ONE });
  await assert.rejects(service.fenceOwnedEvent(String(id), String(owner), tag), { statusCode: 409 });
});

for (const counter of [null, 0, Long.NEG_ONE, Long.MAX_VALUE, Long.MAX_VALUE.subtract(Long.ONE)]) {
  test('MT11 rejects invalid/exhausted/reserved-final-slot revision ' + String(counter), async () => {
    collection.rows[0].writeRevision = counter;
    await assert.rejects(async () => service.fenceOwnedEvent(String(id), String(owner), contentTag(await read())), { statusCode: 503 });
    assert.equal(collection.writes, 0);
  });
}

test('MT11 penultimate usable fence keeps a revision available for the subsequent manual save', async () => {
  collection.rows[0].writeRevision = Long.MAX_VALUE.subtract(Long.fromInt(2));
  const result = await service.fenceOwnedEvent(String(id), String(owner), contentTag(await read()));
  assert.equal(result.writeRevision, Long.MAX_VALUE.subtract(Long.ONE).toString());
  await service.updateOwnedEvent(String(id), String(owner), { title: 'Explicit manual save' }, result.contentTag);
  assert.equal(collection.rows[0].writeRevision.toString(), Long.MAX_VALUE.toString());
});

test('MT11 malformed/stale/missing preconditions and foreign ownership reject without writes', async () => {
  await assert.rejects(service.fenceOwnedEvent(String(id), String(owner)), { statusCode: 428 });
  for (const tag of ['bad', null, 123, contentTag(await read()).replace('v2:', 'v1:')]) {
    await assert.rejects(service.fenceOwnedEvent(String(id), String(owner), tag), error => [400, 409].includes(error.statusCode));
  }
  await assert.rejects(service.fenceOwnedEvent(String(id), String(new ObjectId()), contentTag(await read())), { statusCode: 404 });
  assert.equal(collection.writes, 0);
});

test('MT11 exact-content interference defeats fence even when an external writer did not increment revision', async () => {
  const raw = await read();
  collection.rows[0].message = null;
  await assert.rejects(repo.fenceOwnedEvent(raw, String(owner)), { statusCode: 409 });
  assert.equal(collection.writes, 0);
});


test('MT11 fence refuses malformed publication state without rewriting or repairing it', async () => {
  Object.assign(collection.rows[0], { status: 'published', slug: 'invalid-snapshot', contentModelVersion: 2, publishedSnapshot: null });
  const before = await read();
  await assert.rejects(service.fenceOwnedEvent(String(id), String(owner), contentTag(before)), { statusCode: 503 });
  assert.deepEqual(await read(), before);
  assert.equal(collection.writes, 0);
});

test('MT11 fence rejects deleted invitations without consuming a revision', async () => {
  collection.rows[0].status = 'deleted';
  await assert.rejects(service.fenceOwnedEvent(String(id), String(owner), contentTag(await read())), { statusCode: 409 });
  assert.equal(collection.writes, 0);
});
