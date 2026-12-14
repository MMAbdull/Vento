const { ObjectId, Long } = require('mongoose').mongo;
const repository = require('../repositories/draftRecoveryRepository');
const eventService = require('./eventService');
const { EventError } = require('../utils/eventVersion');
const { FIELDS } = require('../utils/eventContent');
const version = require('../utils/draftRecoveryVersion');
const { emptyFields, validateBody, validateFields, validateManualFields } = require('../utils/draftRecoveryValidation');
const lifecycle = require('./draftLifecycleService');
const admission = require('../utils/draftLifecycleAdmission');

async function open(owner, body) {
  validateBody(body, ['eventId', 'workspaceKey'], []);
  if (Object.keys(body).length !== 1) throw new EventError('Specify one working-copy scope');
  let scopeKind, scopeKey, eventId, fields = emptyFields(), manualBaseline = null;
  if (Object.hasOwn(body, 'eventId')) {
    if (typeof body.eventId !== 'string' || !/^[a-f0-9]{24}$/i.test(body.eventId)) throw new EventError('Invalid event ID');
    const event = await eventService.findOwnedEventById(body.eventId, owner);
    if (!event) throw new EventError('Event not found', 404);
    const existing = await repository.findForEvent(body.eventId, owner);
    if (existing) return { data: version.dto(existing), created: false };
    if (!['draft', 'published', 'unpublished'].includes(event.status)) throw new EventError('Event cannot have a working copy', 409);
    eventId = new ObjectId(event._id);
    scopeKind = 'existing'; scopeKey = `event:${eventId}`;
    fields = Object.fromEntries(FIELDS.map(name => [name, name === 'date' ? event.date?.slice(0, 10) : event[name] ?? '']));
    validateManualFields(fields, true);
    manualBaseline = { contentTag: event.contentTag, fields: { ...fields } };
  } else {
    if (typeof body.workspaceKey !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(body.workspaceKey)) {
      throw new EventError('Invalid workspace key');
    }
    scopeKind = 'new'; scopeKey = `new:${body.workspaceKey.toLowerCase()}`; eventId = new ObjectId();
  }
  const now = new Date();
  const raw = { _id: version.identity(owner, scopeKey), owner: new ObjectId(owner), scopeKey, scopeKind, eventId,
    schemaVersion: 1, fields, manualBaseline, writeRevision: Long.ZERO, createdAt: now, updatedAt: now,
    lastMeaningfulActivityAt: null, saveIntent: null };
  if (scopeKind === 'new') Object.assign(raw, admission.enrollment(owner, eventId, now));
  const result = await repository.initialize(raw);
  return { data: version.dto(result.raw), created: result.created };
}

async function owned(id, owner) {
  if (typeof id !== 'string' || !version.idPattern.test(id)) throw new EventError('Invalid working-copy ID');
  const raw = await repository.findOwned(id, owner);
  if (!raw) throw new EventError('Working copy not found', 404);
  version.assertRecord(raw);
  if ((raw.scopeKind === 'existing' || raw.manualBaseline !== null)
      && !(await eventService.canAccessOwnedEvent(String(raw.eventId), owner))) {
    throw new EventError('Working copy not found', 404);
  }
  return raw;
}

async function read(id, owner) {
  return version.dto(await owned(id, owner));
}

async function update(id, owner, body) {
  validateBody(body, ['fields', 'expectedContentTag'], ['fields']);
  const fields = validateFields(body.fields);
  const raw = await owned(id, owner);
  version.checkTag(raw, body.expectedContentTag);
  version.revision(raw, true);
  const authority = await lifecycle.copyAuthority(raw, owner);
  admission.assertActive(authority.raw);
  return version.dto(await repository.updateFields(raw, owner, fields, authority.lifecycle.authority === 'working-copy'));
}

async function fence(id, owner, body) {
  validateBody(body, ['expectedContentTag'], []);
  const raw = await owned(id, owner);
  version.checkTag(raw, body.expectedContentTag);
  version.revision(raw, true, true);
  return version.dto(await repository.fence(raw, owner));
}

// Explicit foreground-edit signal only. Ordinary recovery operations never call it.
async function activity(id, owner, body, now = Date.now()) {
  validateBody(body, ['expectedContentTag'], []);
  const raw = await owned(id, owner);
  version.checkTag(raw, body.expectedContentTag);
  if (raw.saveIntent !== null) throw new EventError('A Save is still being checked', 409);
  const authority = await lifecycle.copyAuthority(raw, owner);
  admission.assertActive(authority.raw);
  if (authority.lifecycle.authority === 'event') return version.dto(raw);
  if (!Number.isFinite(now) || now < raw.createdAt.getTime()) throw new EventError('Activity time requires review', 503);
  if (raw.lastMeaningfulActivityAt && now - raw.lastMeaningfulActivityAt.getTime() < 60000) return version.dto(raw);
  version.revision(raw, true);
  if (Object.hasOwn(raw, 'lifecycle') || Object.hasOwn(raw, 'entitlementProtection')) {
    return lifecycle.activityCopy(raw, owner);
  }
  return version.dto(await repository.activity(raw, owner, now));
}

async function list(owner, query) {
  if (Object.keys(query).some(key => !['limit', 'cursor'].includes(key))) throw new EventError('Invalid listing query');
  const value = query.limit ?? '20';
  if (typeof value !== 'string' || !/^\d{1,2}$/.test(value) || Number(value) < 1 || Number(value) > 50) throw new EventError('Invalid page size');
  let cursor = null;
  if (query.cursor !== undefined) {
    try {
      if (typeof query.cursor !== 'string' || query.cursor.length > 240 || !/^[\w-]+$/.test(query.cursor)) throw Error();
      cursor = JSON.parse(Buffer.from(query.cursor, 'base64url').toString());
      validateBody(cursor, ['createdAt', 'id']);
      if (!version.idPattern.test(cursor.id) || new Date(cursor.createdAt).toISOString() !== cursor.createdAt) throw Error();
    } catch { throw new EventError('Invalid page cursor'); }
  }
  const limit = Number(value);
  const rows = await repository.list(owner, limit, cursor);
  const page = rows.slice(0, limit);
  const items = [];
  for (const raw of page) {
    const data = version.dto(raw);
    if ((raw.scopeKind === 'existing' || raw.manualBaseline !== null)
        && !(await eventService.canAccessOwnedEvent(data.eventId, owner))) continue;
    items.push({ id: data.id, scopeKind: data.scopeKind, eventId: data.eventId, title: data.fields.title,
      eventType: data.fields.eventType, language: data.fields.language, createdAt: data.createdAt, updatedAt: data.updatedAt,
      manuallySaved: data.manualBaseline !== null,
      hasProgress: FIELDS.some(name => data.fields[name] !== emptyFields()[name]),
      lifecycle: (await lifecycle.copyAuthority(raw, owner, new Date(), false)).lifecycle });
  }
  const last = page.at(-1);
  const nextCursor = rows.length > limit ? Buffer.from(JSON.stringify({ createdAt: last.createdAt.toISOString(), id: last._id })).toString('base64url') : null;
  return { items, nextCursor, ownerId: owner };
}

module.exports = { open, owned, read, update, fence, activity, list };
