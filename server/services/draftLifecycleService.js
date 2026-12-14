const events = require('../repositories/eventRepository');
const copies = require('../repositories/draftRecoveryRepository');
const writes = require('../repositories/draftLifecycleRepository');
const eventVersion = require('../utils/eventVersion');
const copyVersion = require('../utils/draftRecoveryVersion');
const { validateBody } = require('../utils/draftRecoveryValidation');
const { evaluateDraftLifecycle } = require('../utils/draftLifecycle');
const { expirationProtection } = require('./invitationEntitlements');

function failure(code, message, status = 409) {
  return Object.assign(new eventVersion.EventError(message, status), { code });
}

function validateId(id, copy = false) {
  if (typeof id !== 'string' || !(copy ? copyVersion.idPattern : /^[a-f0-9]{24}$/i).test(id)) {
    throw failure('LIFECYCLE_INVALID_ID', 'Invalid invitation identifier', 400);
  }
}

function describe(raw, authority, now = new Date(), includeTag = true) {
  const invitationId = String(authority === 'event' ? raw._id : raw.eventId);
  const protection = expirationProtection(raw, { ownerId: String(raw.owner), invitationId });
  const policy = evaluateDraftLifecycle(raw, { protectionDecision: protection.decision, now });
  if (policy.state === 'unavailable') throw failure('LIFECYCLE_UNAVAILABLE', 'Invitation lifecycle requires review', 503);
  const version = authority === 'event' ? eventVersion : copyVersion;
  const result = { state: policy.state, authority, authorityId: String(raw._id),
    expiresAt: policy.expiresAt?.toISOString() ?? null,
    recoveryUntil: policy.recoveryUntil?.toISOString() ?? null,
    serverNow: now.toISOString(), canRecover: policy.state === 'expired-recoverable' };
  // Lists omit write proofs. GET envelopes keep them outside content snapshots.
  if (includeTag) result.authorityContentTag = version.contentTag(raw);
  return result;
}

async function ownedEvent(id, owner) {
  validateId(id);
  const raw = await events.findOwnedEventById(id, owner);
  if (!raw) throw failure('LIFECYCLE_NOT_FOUND', 'Invitation not found', 404);
  eventVersion.eventDTO(raw);
  return raw;
}

async function copyAuthority(raw, owner, now = new Date(), includeTag = true) {
  copyVersion.assertRecord(raw);
  if (String(raw.owner) !== owner) throw failure('LIFECYCLE_NOT_FOUND', 'Invitation not found', 404);
  const event = await events.findEventById(String(raw.eventId));
  if (event) {
    if (String(event.owner) !== owner) throw failure('LIFECYCLE_NOT_FOUND', 'Invitation not found', 404);
    eventVersion.eventDTO(event);
    return { raw: event, lifecycle: describe(event, 'event', now, includeTag) };
  }
  if (raw.scopeKind !== 'new' || raw.manualBaseline !== null) {
    throw failure('LIFECYCLE_UNAVAILABLE', 'Invitation association requires review', 503);
  }
  const associations = await copies.findAssociations(String(raw.eventId));
  if (associations.length !== 1 || associations[0]._id !== raw._id) {
    throw failure('LIFECYCLE_UNAVAILABLE', 'Invitation association requires review', 503);
  }
  return { raw, lifecycle: describe(raw, 'working-copy', now, includeTag) };
}

async function ownedCopy(id, owner) {
  validateId(id, true);
  const raw = await copies.findOwned(id, owner);
  if (!raw) throw failure('LIFECYCLE_NOT_FOUND', 'Invitation not found', 404);
  copyVersion.assertRecord(raw);
  return raw;
}

async function readEvent(id, owner) {
  const raw = await ownedEvent(id, owner);
  return { data: eventVersion.eventDTO(raw), lifecycle: describe(raw, 'event') };
}

async function readCopy(id, owner) {
  const raw = await ownedCopy(id, owner);
  const authority = await copyAuthority(raw, owner);
  return { data: copyVersion.dto(raw), lifecycle: authority.lifecycle };
}

function commandBody(body) {
  validateBody(body, ['expectedContentTag'], []);
}

async function recoverEvent(id, owner, body) {
  commandBody(body);
  const raw = await ownedEvent(id, owner);
  eventVersion.checkTag(raw, body.expectedContentTag);
  const lifecycle = describe(raw, 'event');
  if (!lifecycle.canRecover) throw failure('LIFECYCLE_NOT_RECOVERABLE', 'This draft cannot be recovered now');
  if (await copies.findPendingSave(id, owner)) {
    throw failure('LIFECYCLE_PENDING_SAVE', 'A previous Save must be checked before recovery');
  }
  const result = await writes.recoverEvent(raw, owner);
  if (!result) throw failure('LIFECYCLE_CONFLICT', 'The invitation or recovery window changed. Check its current state');
  return { data: eventVersion.eventDTO(result), lifecycle: describe(result, 'event') };
}

async function activityEvent(id, owner, body) {
  commandBody(body);
  const raw = await ownedEvent(id, owner);
  eventVersion.checkTag(raw, body.expectedContentTag);
  const lifecycle = describe(raw, 'event');
  if (['protected', 'exempt-unknown'].includes(lifecycle.state)) {
    // No enrollment and no artificial activity clock for legacy/protected records.
    return { data: eventVersion.eventDTO(raw), lifecycle };
  }
  if (lifecycle.state !== 'active') throw failure('LIFECYCLE_EXPIRED', 'Recover this draft before continuing');
  if (await copies.findPendingSave(id, owner)) {
    throw failure('LIFECYCLE_PENDING_SAVE', 'A previous Save must be checked before recording activity');
  }
  const last = raw.lifecycle.lastMeaningfulActivityAt;
  if (last && Date.now() - last.getTime() < 60000) return { data: eventVersion.eventDTO(raw), lifecycle };
  const result = await writes.activityEvent(raw, owner);
  if (!result) throw failure('LIFECYCLE_CONFLICT', 'The invitation or activity window changed. Check its current state');
  return { data: eventVersion.eventDTO(result), lifecycle: describe(result, 'event') };
}

async function recoverCopy(id, owner, body) {
  commandBody(body);
  const raw = await ownedCopy(id, owner);
  copyVersion.checkTag(raw, body.expectedContentTag);
  const authority = await copyAuthority(raw, owner);
  if (authority.lifecycle.authority !== 'working-copy') {
    throw failure('LIFECYCLE_AUTHORITY_CHANGED', 'Open the saved invitation to check its current state');
  }
  if (!authority.lifecycle.canRecover) throw failure('LIFECYCLE_NOT_RECOVERABLE', 'This draft cannot be recovered now');
  if (raw.saveIntent !== null) throw failure('LIFECYCLE_PENDING_SAVE', 'A previous Save must be checked before recovery');
  const result = await writes.recoverCopy(raw, owner);
  if (!result) throw failure('LIFECYCLE_CONFLICT', 'The draft or recovery window changed. Check its current state');
  const verified = await copyAuthority(result, owner);
  if (verified.lifecycle.authority !== 'working-copy') {
    // A concurrent first insert can change authority; the obsolete copy clock is ignored.
    throw failure('LIFECYCLE_AUTHORITY_CHANGED', 'The invitation was saved. Check its current state');
  }
  return { data: copyVersion.dto(result), lifecycle: verified.lifecycle };
}

async function activityCopy(raw, owner) {
  const authority = await copyAuthority(raw, owner);
  if (authority.lifecycle.authority !== 'working-copy'
      || ['protected', 'exempt-unknown'].includes(authority.lifecycle.state)) return copyVersion.dto(raw);
  if (authority.lifecycle.state !== 'active') throw failure('LIFECYCLE_EXPIRED', 'Recover this draft before continuing');
  const result = await writes.activityCopy(raw, owner);
  if (!result) throw failure('LIFECYCLE_CONFLICT', 'The draft or activity window changed. Check its current state');
  const verified = await copyAuthority(result, owner);
  if (verified.lifecycle.authority !== 'working-copy') {
    throw failure('LIFECYCLE_AUTHORITY_CHANGED', 'The invitation was saved. Check its current state');
  }
  return copyVersion.dto(result);
}

module.exports = { describe, copyAuthority, readEvent, readCopy, recoverEvent, recoverCopy, activityEvent, activityCopy };
