import { ApiError } from '../../api/request';
import { invitationFingerprint } from './editorWriteCoordinator';
import { verifyFence } from '../invitation-management/eventRecoveryVerification';

export const recoveryOptions = Object.freeze({ timeoutMs: 15000 });
export const recoveryConflict = review => Object.assign(new ApiError(
  'We found different saved changes. Review required. Your edits remain here.',
  { kind: 'http', status: 409 },
), { review });
export const recoveryUnknown = () => new ApiError(
  'Unable to verify saved progress. Try again when connected. Your edits remain here.', { kind: 'protocol' },
);
export const recoveryBusy = () => new ApiError(
  'Another Save is still being checked. Keep your edits here and check saved progress again.', { kind: 'protocol' },
);
export const sameFields = (a, b) => invitationFingerprint(a) === invitationFingerprint(b);
export const canonicalSaveFields = fields => ({ ...fields,
  title: fields.title.trim(), venue: fields.venue.trim(), message: fields.message.trim(),
  date: Number.isFinite(Date.parse(fields.date)) ? new Date(fields.date).toISOString().slice(0, 10) : fields.date,
});

function revision(copy) {
  return BigInt(copy.writeRevision);
}

function fenceState(copy) {
  return JSON.stringify(Object.fromEntries(Object.entries(copy).filter(([key]) => !['contentTag', 'writeRevision'].includes(key))));
}

export function verifyWorkingFence(previous, fenced) {
  if (fenced.id !== previous.id || fenced.eventId !== previous.eventId || revision(fenced) !== revision(previous) + 1n
      || fenceState(fenced) !== fenceState(previous)) throw recoveryUnknown();
  return fenced;
}

// A read alone cannot cancel a delayed PUT. If unchanged, establish a barrier in
// this version domain before permitting another write. No content is replayed.
export async function recoverWorkingCopy(api, token, guard) {
  const copy = (await api.read(token.workingCopyId, recoveryOptions)).data;
  guard();
  if (copy.saveIntent !== null) throw recoveryBusy();
  const oldRevision = BigInt(token.expectedTag.split(':')[2]);
  if (revision(copy) > oldRevision && sameFields(copy.fields, token.fields)) {
    return { copy, committed: token.phase !== 'fence-review' };
  }
  if (copy.contentTag !== token.expectedTag) {
    if (revision(copy) > oldRevision && invitationFingerprint(copy.fields) === token.baseFingerprint) return { copy, committed: false };
    throw recoveryConflict({ copy });
  }
  const fenced = (await api.fence(copy.id, copy.contentTag, recoveryOptions)).data;
  guard();
  verifyWorkingFence(copy, fenced);
  return { copy: fenced, committed: false };
}

export function verifySaveResult(result, copy, intent, ownerId) {
  const receipt = result.recovery?.lastSave;
  const event = result.event;
  if (result.state !== 'saved' || result.recovery.id !== copy.id || event?._id !== copy.eventId
      || event.owner !== ownerId || receipt?.id !== intent.id || receipt.requestId !== intent.requestId
      || receipt.reservationTag !== intent.reservationTag || receipt.contentHash !== intent.contentHash
      || receipt.eventTag !== event.contentTag || receipt.outcome !== 'saved'
      || result.recovery.saveIntent !== null || result.recovery.manualBaseline?.contentTag !== event.contentTag
      || !sameFields(canonicalSaveFields({ ...event, date: event.date.slice(0, 10) }), intent.fields)) throw recoveryUnknown();
  return result;
}

// Inspect/acknowledge and fence only. A missing first-create requires an active
// customer Save invocation; background recovery never inserts an Event.
export async function reconcileIntent(api, copy, intent, ownerId, guard, allowCreate = false) {
  const send = async request => {
    try { return await request(); } catch (error) {
      if (error.code?.startsWith('LIFECYCLE_')) throw error;
      // A second race requires fresh verification; it is not proof of different content.
      if (error.status === 409) throw recoveryUnknown();
      throw error;
    }
  };
  if (copy.saveIntent && copy.saveIntent.id !== intent.id) throw recoveryBusy();
  if (!copy.saveIntent && copy.lastSave?.id !== intent.id) throw recoveryConflict({ copy });
  let result = (await send(() => api.reconcileSave(copy.id, { intentId: intent.id,
    expectedContentTag: copy.contentTag }, recoveryOptions))).data;
  guard();
  if (result.state === 'saved') return verifySaveResult(result, copy, intent, ownerId);
  if (result.state === 'superseded' && result.recovery.lastSave?.id === intent.id
      && result.recovery.lastSave.requestId === intent.requestId && result.recovery.lastSave.contentHash === intent.contentHash
      && result.event?.owner === ownerId && result.event._id === copy.eventId
      && sameFields({ ...result.event, date: result.event.date.slice(0, 10) }, intent.baseline?.fields ?? {})
      && BigInt(result.event.contentTag.split(':')[2]) > (intent.expectedRevision === 'missing' ? -1n : BigInt(intent.expectedRevision))
      && result.recovery.manualBaseline?.contentTag === result.event.contentTag) return result;
  if (result.recovery.saveIntent?.id !== intent.id) throw recoveryConflict({ copy: result.recovery, event: result.event });
  if (result.state === 'reserved' && allowCreate) {
    result = (await send(() => api.executeSave(copy.id, { intentId: intent.id,
      expectedContentTag: result.recovery.contentTag }, recoveryOptions))).data;
    guard();
    if (result.state === 'saved') return verifySaveResult(result, copy, intent, ownerId);
  }
  if (intent.kind === 'create') {
    if (!allowCreate || result.event) throw recoveryUnknown();
    result = (await send(() => api.executeSave(copy.id, { intentId: intent.id,
      expectedContentTag: result.recovery.contentTag, continueFirstCreate: true }, recoveryOptions))).data;
    guard();
    return verifySaveResult(result, copy, intent, ownerId);
  }
  const event = result.event;
  if (!event || event.owner !== ownerId || event._id !== copy.eventId) throw recoveryUnknown();
  if (event.contentTag === intent.expectedEventTag) {
    result = (await send(() => api.reconcileSave(copy.id, { intentId: intent.id,
      expectedContentTag: result.recovery.contentTag, resolution: 'fence' }, recoveryOptions))).data;
    guard();
    if (result.state === 'saved') return verifySaveResult(result, copy, intent, ownerId);
    verifyFence(result.event, event, ownerId);
  }
  if (!result.event || !sameFields({ ...result.event, date: result.event.date.slice(0, 10) }, intent.baseline.fields)
      || BigInt(result.event.contentTag.split(':')[2]) <= (intent.expectedRevision === 'missing' ? -1n : BigInt(intent.expectedRevision))) throw recoveryConflict({ copy: result.recovery, event: result.event });
  const accepted = (await send(() => api.reconcileSave(copy.id, { intentId: intent.id,
    expectedContentTag: result.recovery.contentTag, resolution: 'accept-current',
    expectedEventTag: result.event.contentTag }, recoveryOptions))).data;
  guard();
  if (accepted.state !== 'superseded' || accepted.recovery.lastSave?.id !== intent.id
      || accepted.recovery.manualBaseline?.contentTag !== result.event.contentTag
      || accepted.event?.contentTag !== result.event.contentTag) throw recoveryUnknown();
  return accepted;
}
