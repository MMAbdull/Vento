const { Long } = require('mongoose').mongo;
const recovery = require('./draftRecoveryService');
const repository = require('../repositories/draftRecoveryRepository');
const events = require('./eventService');
const { EventError } = require('../utils/eventVersion');
const version = require('../utils/draftRecoveryVersion');
const intentVersion = require('../utils/draftSaveIntent');
const lifecycle = require('./draftLifecycleService');
const admission = require('../utils/draftLifecycleAdmission');
const { validateBody, validateFields, validateManualFields, MAX_SAVE_COMMAND_BYTES } = require('../utils/draftRecoveryValidation');

function capacity(raw, steps) {
  if (BigInt(version.revision(raw)) > BigInt(Long.MAX_VALUE.toString()) - BigInt(steps)) {
    throw new EventError('Working-copy revision capacity requires review', 503);
  }
}

function result(state, raw, event = null) {
  return { state, recovery: version.dto(raw), event };
}

async function canonicalFields(fields, owner) {
  validateManualFields(fields);
  const canonical = await events.prepareSaveFields(fields, owner);
  return intentVersion.eventFields(canonical);
}

function sameContent(event, intent) {
  return intentVersion.contentHash(intentVersion.eventFields(event)) === intent.contentHash
    && new Date(event.date).toISOString() === `${intent.fields.date}T00:00:00.000Z`;
}

function advanced(event, intent) {
  if (event.writeRevision === null) return false;
  return BigInt(event.writeRevision) > (intent.expectedRevision === 'missing' ? -1n : BigInt(intent.expectedRevision));
}

async function completed(raw, owner) {
  const event = await events.findOwnedEventById(String(raw.eventId), owner);
  return result(event?.contentTag === raw.lastSave.eventTag ? raw.lastSave.outcome : 'conflict', raw, event);
}

async function reserve(id, owner, body) {
  validateBody(body, ['requestId', 'fields', 'expectedContentTag', 'expectedEventTag'], ['requestId', 'fields'], MAX_SAVE_COMMAND_BYTES);
  if (typeof body.requestId !== 'string' || !intentVersion.uuid.test(body.requestId)) throw new EventError('Invalid Save request ID');
  const raw = await recovery.owned(id, owner);
  const reused = [raw.saveIntent, raw.lastSave].find(item => item?.requestId === body.requestId);
  if (reused && reused.reservationTag !== body.expectedContentTag) {
    throw new EventError('Save request identity is already bound to a different precondition', 409);
  }
  const fields = await canonicalFields(body.fields, owner);
  const contentHash = intentVersion.contentHash(fields);
  const intentId = intentVersion.identity(id, body.requestId, body.expectedContentTag);
  const previous = raw.saveIntent?.id === intentId ? raw.saveIntent : raw.lastSave?.id === intentId ? raw.lastSave : null;
  if (previous) {
    if (previous.contentHash !== contentHash || previous.expectedEventTag !== body.expectedEventTag) {
      throw new EventError('Save request identity is already bound to different content', 409);
    }
    return raw.saveIntent?.id === intentId ? result(raw.saveIntent.state, raw) : completed(raw, owner);
  }
  version.checkTag(raw, body.expectedContentTag);
  if (raw.saveIntent !== null) throw new EventError('Resolve the pending Save intent before another Save', 409);
  if (body.expectedEventTag === undefined) throw new EventError('Saved-version precondition required', 428);
  const baseline = raw.manualBaseline;
  let expectedRevision = null;
  if (baseline === null) {
    if (body.expectedEventTag !== null) throw new EventError('A new invitation requires a null saved baseline');
  } else {
    expectedRevision = intentVersion.eventTag(body.expectedEventTag, raw.eventId);
    if (!expectedRevision) throw new EventError('Invalid saved-version precondition');
    const event = await events.findOwnedEventById(String(raw.eventId), owner);
    if (!event) throw new EventError('Event not found', 404);
    if (baseline.contentTag !== body.expectedEventTag || event.contentTag !== body.expectedEventTag) {
      throw new EventError('Saved invitation changed; explicitly reconcile the baseline', 409);
    }
  }
  capacity(raw, 3); // Reservation, attempt claim and acknowledgement each advance the recovery revision.
  const intent = { id: intentId, requestId: body.requestId, reservationTag: body.expectedContentTag,
    kind: baseline === null ? 'create' : 'update', eventId: raw.eventId,
    expectedEventTag: body.expectedEventTag, expectedRevision, baseline, fields, contentHash,
    state: 'reserved', createdAt: new Date(), attemptedAt: null };
  const authority = await lifecycle.copyAuthority(raw, owner);
  admission.assertActive(authority.raw);
  try {
    let progress;
    try { progress = validateFields(body.fields); } catch {
      // Keep bounded progress intact when only the explicit manual payload is larger.
      progress = undefined;
    }
    return result('reserved', await repository.reserveIntent(raw, owner, intent, progress,
      authority.lifecycle.authority === 'working-copy'));
  } catch (error) {
    if (!(error instanceof EventError) || error.statusCode !== 409) throw error;
    const current = await recovery.owned(id, owner);
    if (current.saveIntent?.id === intent.id && current.saveIntent.contentHash === contentHash
        && current.saveIntent.expectedEventTag === intent.expectedEventTag) return result(current.saveIntent.state, current);
    throw error;
  }
}

function checkIntent(raw, intentId) {
  if (typeof intentId !== 'string' || !intentVersion.hash.test(intentId)) throw new EventError('Invalid Save intent ID');
  if (raw.saveIntent?.id !== intentId && raw.lastSave?.id !== intentId) {
    throw new EventError('Save intent is not current for this working copy', 409);
  }
}

async function acknowledge(raw, owner, event, outcome) {
  const intent = raw.saveIntent;
  const current = await recovery.owned(raw._id, owner);
  if (current.saveIntent?.id !== intent.id) {
    return current.lastSave?.id === intent.id ? completed(current, owner) : result('conflict', current, event);
  }
  if (current.saveIntent.contentHash !== intent.contentHash || current.saveIntent.expectedEventTag !== intent.expectedEventTag) {
    throw new EventError('Stored Save intent requires review', 503);
  }
  const lastSave = { id: intent.id, requestId: intent.requestId, reservationTag: intent.reservationTag,
    eventId: intent.eventId, contentHash: intent.contentHash, expectedEventTag: intent.expectedEventTag,
    outcome, eventTag: event.contentTag, acknowledgedAt: new Date() };
  try {
    const saved = await repository.saveState(current, owner, { saveIntent: null, lastSave,
      manualBaseline: { contentTag: event.contentTag, fields: intentVersion.eventFields(event) } });
    return result(outcome, saved, event);
  } catch (error) {
    // The Event is already verified. Never repeat its write to repair a failed recovery acknowledgement.
    if (error instanceof EventError && error.statusCode !== 409 && error.statusCode !== 503) throw error;
    return result('uncertain', current, event);
  }
}

async function inspect(raw, owner) {
  const requestedIntent = raw.saveIntent.id;
  raw = await recovery.owned(raw._id, owner);
  if (raw.saveIntent?.id !== requestedIntent) {
    return raw.lastSave?.id === requestedIntent ? completed(raw, owner) : result('conflict', raw);
  }
  const intent = raw.saveIntent;
  const event = await events.findOwnedEventById(String(raw.eventId), owner);
  if (!event) return result(intent.state === 'reserved' ? 'reserved' : 'uncertain', raw);
  if (sameContent(event, intent) && (intent.kind === 'create' || advanced(event, intent))) {
    return acknowledge(raw, owner, event, 'saved');
  }
  if (intent.kind === 'update' && event.contentTag === intent.expectedEventTag) {
    return result(intent.state === 'reserved' ? 'reserved' : 'uncertain', raw, event);
  }
  return result('conflict', raw, event);
}

async function execute(id, owner, body) {
  validateBody(body, ['intentId', 'expectedContentTag', 'continueFirstCreate'], ['intentId']);
  if (body.continueFirstCreate !== undefined && typeof body.continueFirstCreate !== 'boolean') throw new EventError('Invalid continuation confirmation');
  let raw = await recovery.owned(id, owner);
  checkIntent(raw, body.intentId);
  if (raw.saveIntent?.id !== body.intentId) return completed(raw, owner);
  version.checkTag(raw, body.expectedContentTag);
  let intent = raw.saveIntent;
  if (body.continueFirstCreate === true && intent.kind !== 'create') throw new EventError('Continuation is only valid for the immutable first creation');
  const existing = await events.findOwnedEventById(String(raw.eventId), owner);
  if (intent.kind === 'create' && existing) return inspect(raw, owner);
  if (intent.state === 'attempted' && !(intent.kind === 'create' && body.continueFirstCreate === true)) {
    return inspect(raw, owner);
  }
  let authority;
  try {
    authority = await lifecycle.copyAuthority(raw, owner);
  } catch (error) {
    if (intent.kind === 'create' && error.statusCode === 404) {
      throw new EventError('Reserved invitation identity is unavailable', 409);
    }
    throw error;
  }
  admission.assertActive(authority.raw);
  capacity(raw, 2); // A fresh guarded claim, including continuation, plus acknowledgement.
  raw = await repository.saveState(raw, owner, { saveIntent: { ...intent, state: 'attempted',
    attemptedAt: intent.attemptedAt ?? new Date() } }, authority.lifecycle.authority === 'working-copy');
  intent = raw.saveIntent;
  try {
    if (intent.kind === 'create') {
      await events.createReservedEvent({ ...intent.fields, owner }, String(raw.eventId), admission.transfer(raw));
    } else {
      await events.updateOwnedEvent(String(raw.eventId), owner, intent.fields, intent.expectedEventTag);
    }
  } catch (error) {
    if (error.code === 11000 && !(await events.findOwnedEventById(String(raw.eventId), owner))) {
      throw new EventError('Reserved invitation identity is unavailable', 409);
    }
    // A conflict or transport failure is classified by a fresh owner read, never by a content replay.
  }
  return inspect(raw, owner);
}

async function reconcile(id, owner, body) {
  validateBody(body, ['intentId', 'expectedContentTag', 'resolution', 'expectedEventTag'], ['intentId']);
  const resolution = body.resolution ?? 'inspect';
  if (!['inspect', 'fence', 'accept-current'].includes(resolution)) throw new EventError('Invalid Save resolution');
  const raw = await recovery.owned(id, owner);
  version.checkTag(raw, body.expectedContentTag);
  if (body.intentId === null && raw.saveIntent === null && resolution === 'accept-current' && raw.manualBaseline !== null) {
    const event = await events.findOwnedEventById(String(raw.eventId), owner);
    if (!event) throw new EventError('Event not found', 404);
    if (body.expectedEventTag !== event.contentTag) throw new EventError('Saved invitation changed during review', 409);
    const updated = await repository.saveState(raw, owner, {
      manualBaseline: { contentTag: event.contentTag, fields: intentVersion.eventFields(event) } });
    return result('baseline-accepted', updated, event);
  }
  checkIntent(raw, body.intentId);
  if (raw.saveIntent?.id !== body.intentId) return completed(raw, owner);
  const intent = raw.saveIntent;
  let event = await events.findOwnedEventById(String(raw.eventId), owner);
  if (resolution === 'fence' && intent.kind === 'update' && intent.state === 'attempted'
      && event?.contentTag === intent.expectedEventTag) {
    capacity(raw, 1);
    try {
      await events.fenceOwnedEvent(String(raw.eventId), owner, intent.expectedEventTag);
    } catch (error) {
      if (!(error instanceof EventError) || error.statusCode !== 409) throw error;
    }
    // One bounded re-read also handles an original Save winning against the fence.
    return inspect(raw, owner);
  }
  if (resolution === 'accept-current') {
    if (!event) return result('uncertain', raw);
    if (body.expectedEventTag !== event.contentTag) throw new EventError('Saved invitation changed during review', 409);
    if (intent.kind === 'update' && intent.state === 'attempted' && !advanced(event, intent)) {
      return result('uncertain', raw, event);
    }
    return acknowledge(raw, owner, event, 'superseded');
  }
  return inspect(raw, owner);
}

module.exports = { reserve, execute, reconcile };
