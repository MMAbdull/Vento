const repository = require('../repositories/eventRepository');
const generateSlug = require('../utils/generateSlug');
const { EventError, checkTag, eventDTO, revision } = require('../utils/eventVersion');

const { isLegacy, publishedContent, sameContent, contentFields, publicationInfo } = require('../utils/eventContent');
const { Long, ObjectId } = require('mongoose').mongo;
const lifecycle = require('./draftLifecycleService');
const admission = require('../utils/draftLifecycleAdmission');

async function fenceOwnedEvent(id, owner, expected) {
  const raw = await owned(id, owner);
  checkTag(raw, expected);
  const current = revision(raw, true);
  if (current !== 'missing' && BigInt(current) >= BigInt(Long.MAX_VALUE.toString()) - 1n) {
    throw new EventError('Invitation revision capacity requires review', 503);
  }
  if (!['draft', 'published', 'unpublished'].includes(raw.status)) throw new EventError('Invitation cannot be recovered', 409);
  eventDTO(raw);
  await repository.validateFields(raw, {});
  return eventDTO(await repository.fenceOwnedEvent(raw, owner));
}

function validateId(id) {
  if (typeof id !== 'string' || !/^[a-f\d]{24}$/i.test(id)) throw new EventError('Invalid event ID');
}

async function owned(id, owner) {
  validateId(id);
  const raw = await repository.findOwnedEventById(id, owner);
  if (!raw) throw new EventError('Event not found', 404);
  return raw;
}

async function createEvent(fields) {
  const id = new ObjectId();
  return eventDTO(await repository.createEvent(fields, String(id), admission.enrollment(fields.owner, id, new Date())));
}

async function prepareSaveFields(fields, owner) {
  return repository.validateFields({ owner: new ObjectId(owner) }, fields);
}

async function createReservedEvent(fields, id, metadata) {
  validateId(id);
  return eventDTO(await repository.createEvent(fields, id, metadata));
}

async function findOwnedEventById(id, owner) {
  validateId(id);
  const raw = await repository.findOwnedEventById(id, owner);
  return raw ? eventDTO(raw) : null;
}

async function canAccessOwnedEvent(id, owner) {
  validateId(id);
  return Boolean(await repository.findOwnedEventById(id, owner));
}

async function findEventBySlug(slug) {
  const raw = await repository.findEventBySlug(slug);
  return raw ? eventDTO(raw, false) : null;
}

async function updateOwnedEvent(id, owner, fields, expected) {
  const raw = await owned(id, owner);
  checkTag(raw, expected);
  revision(raw, true);
  if (!['draft', 'published', 'unpublished'].includes(raw.status)) throw new EventError('Invitation cannot be edited', 409);
  return eventDTO(await repository.updateOwnedEvent(raw, owner, fields));
}

async function publishOwnedEvent(id, owner, expected) {
  const raw = await owned(id, owner);
  checkTag(raw, expected);
  revision(raw, true);
  const validSlug = typeof raw.slug === 'string' && /^[\p{L}\p{N}-]+$/u.test(raw.slug);
  if (raw.status === 'published') {
    if (!validSlug) throw new EventError('Published URL requires review', 409);
    let published;
    try { published = publishedContent(raw); } catch { throw new EventError('Published invitation requires review', 503); }
    if (!isLegacy(raw) && sameContent(contentFields(raw), published)) return eventDTO(raw);
  }
  if (!['draft', 'unpublished', 'published'].includes(raw.status)) throw new EventError('Invitation cannot be published', 409);
  if (!validSlug && (raw.status !== 'draft' || (raw.slug !== undefined && raw.slug !== null && raw.slug !== ''))) {
    throw new EventError('Published URL requires review', 409);
  }
  if (raw.theme && raw.theme !== 'classic-rose') throw new EventError('Invitation theme is unsupported');
  const slug = validSlug ? undefined : generateSlug(raw.title || '', String(raw._id));
  return eventDTO(await repository.publishOwnedEvent(raw, owner, slug));
}

async function listOwnedEvents(owner, query) {
  if (Object.keys(query).some(key => !['limit', 'cursor'].includes(key))) throw new EventError('Unsupported listing query');
  const limitText = query.limit ?? '20';
  if (typeof limitText !== 'string' || !/^\d{1,2}$/.test(limitText) || Number(limitText) < 1 || Number(limitText) > 50) throw new EventError('Invalid page size');
  let cursor = null;
  if (query.cursor !== undefined) {
    try {
      if (typeof query.cursor !== 'string' || query.cursor.length > 240 || !/^[\w-]+$/.test(query.cursor)) throw Error();
      cursor = JSON.parse(Buffer.from(query.cursor, 'base64url').toString());
      if (!cursor || Object.keys(cursor).sort().join(',') !== 'createdAt,id') throw Error();
      validateId(cursor.id);
      if (typeof cursor.createdAt !== 'string' || new Date(cursor.createdAt).toISOString() !== cursor.createdAt) throw Error();
    } catch { throw new EventError('Invalid page cursor'); }
  }
  const limit = Number(limitText);
  const rows = await repository.listOwnedEvents(owner, limit, cursor);
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  if (last && (!(last.createdAt instanceof Date) || !Number.isFinite(last.createdAt.getTime()))) throw new EventError('Invitation listing requires review', 503);
  const nextCursor = rows.length > limit
    ? Buffer.from(JSON.stringify({ createdAt: last.createdAt.toISOString(), id: String(last._id) })).toString('base64url') : null;
  const listFields = ['_id', 'title', 'eventType', 'date', 'language', 'theme', 'status', 'slug', 'createdAt', 'updatedAt'];
  return { items: page.map(row => {
    const dto = Object.fromEntries(Object.entries(row).map(([key, value]) => [key, value instanceof Date ? value.toISOString() : key === '_id' ? String(value) : value]));
    try { dto.publication = publicationInfo(row); } catch { throw new EventError('Published invitation requires review', 503); }
    return { ...Object.fromEntries([...listFields, 'publication'].filter(key => Object.hasOwn(dto, key)).map(key => [key, dto[key]])),
      lifecycle: lifecycle.describe(row, 'event', new Date(), false) };
  }), nextCursor };
}

module.exports = { createEvent, createReservedEvent, prepareSaveFields, findOwnedEventById, canAccessOwnedEvent, findEventBySlug, updateOwnedEvent, publishOwnedEvent, listOwnedEvents, fenceOwnedEvent };
