import { draftRecoveryApi } from '../../api/draftRecoveryApi';
import { getEventById, fenceEventRevision } from '../../api/eventApi';
import { savedSnapshot, sameSavedVersion, versionAdvanced } from '../invitation-management/compareInvitationFields';
import { verifyFence } from '../invitation-management/eventRecoveryVerification';
import { emptyFields } from './guestDraftStorage';
import { invitationFingerprint } from './editorWriteCoordinator';
import { canonicalSaveFields, sameFields, recoveryConflict, recoveryUnknown, recoveryOptions,
  recoverWorkingCopy, reconcileIntent, verifySaveResult, verifyWorkingFence, recoveryBusy } from './editorRecovery';

async function alignManualBaseline(api, copy, event, guard, phase) {
  phase({ phase: 'baseline', domain: 'working-copy', workingCopyId: copy.id,
    expectedTag: copy.contentTag, baseFingerprint: invitationFingerprint(copy.fields) });
  const accept = current => api.reconcileSave(current.id, { intentId: null, expectedContentTag: current.contentTag,
    resolution: 'accept-current', expectedEventTag: event.contentTag }, recoveryOptions);
  let result;
  try {
    result = (await accept(copy)).data;
  } catch (error) {
    if (error.status >= 400 && error.status < 500 && error.status !== 409) throw error;
    const current = (await api.read(copy.id, recoveryOptions)).data;
    guard();
    if (error.status === 409) {
      const latest = (await getEventById(copy.eventId, recoveryOptions)).data;
      guard();
      if (latest.owner !== event.owner || latest._id !== event._id) throw recoveryUnknown();
      if (latest.contentTag !== event.contentTag) throw recoveryConflict({ copy: current, event: latest });
    }
    if (current.saveIntent) throw recoveryConflict({ copy: current, event });
    if (current.manualBaseline?.contentTag === event.contentTag) return current;
    if (current.contentTag !== copy.contentTag) throw recoveryConflict({ copy: current, event });
    const fenced = (await api.fence(copy.id, copy.contentTag, recoveryOptions)).data;
    guard();
    verifyWorkingFence(copy, fenced);
    try { result = (await accept(fenced)).data; } catch (failure) {
      if (failure.status === 409) throw recoveryUnknown();
      throw failure;
    }
  }
  guard();
  if (result.state !== 'baseline-accepted' || result.event?.contentTag !== event.contentTag
      || result.recovery.manualBaseline?.contentTag !== event.contentTag) throw recoveryUnknown();
  return result.recovery;
}

async function recoverLegacySave(previous, workspace, token, guard) {
  if (previous?.domain === 'event' && !previous.workingCopyId && !previous.phase) {
    if (!previous.eventId) throw recoveryUnknown(); // A historical unreserved create cannot be duplicated safely.
    let event = (await getEventById(previous.eventId, recoveryOptions)).data;
    guard();
    if (event.owner !== token.ownerId || event._id !== previous.eventId) throw recoveryUnknown();
    if (event.contentTag === previous.baseTag) {
      const response = await fenceEventRevision(event._id, event.contentTag, recoveryOptions);
      guard();
      if (response.success === false) throw recoveryUnknown();
      verifyFence(response.data, event, token.ownerId);
      event = response.data;
    }
    if (!versionAdvanced(event.contentTag, previous.baseTag)) throw recoveryUnknown();
    if (!sameFields({ ...event, date: event.date.slice(0, 10) }, workspace.confirmedSaved.fields)
        && !sameFields({ ...event, date: event.date.slice(0, 10) }, canonicalSaveFields(previous.fields))) throw recoveryConflict({ event });
    workspace = { ...workspace, confirmedSaved: savedSnapshot(event) };
  }
  return workspace;
}

async function openSaveCopy({ api, writes, token, previous, workspace, phase, guard, bind }) {
  let copy;
  if (previous?.domain === 'working-copy' && previous.workingCopyId) {
    copy = (await recoverWorkingCopy(api, previous, guard)).copy;
    bind(copy);
  } else {
    const binding = workspace.operation.recovery;
    const id = previous?.workingCopyId ?? binding?.id;
    if (id) copy = (await api.read(id, recoveryOptions)).data;
    else {
      const workspaceId = writes.recoveryScope(token);
      phase({ workspaceId, phase: 'open' });
      copy = (await (token.eventId ? api.openEvent(token.eventId, recoveryOptions)
        : api.openNew(workspaceId, recoveryOptions))).data;
    }
    guard();
    if (token.eventId && copy.eventId !== token.eventId) throw recoveryUnknown();
    if (!id && !copy.saveIntent && !sameFields(copy.fields, token.fields)
        && !sameFields(copy.fields, workspace.confirmedSaved?.fields ?? emptyFields())
        && !sameFields(copy.fields, copy.manualBaseline?.fields ?? emptyFields())) throw recoveryConflict({ copy });
    // A newer working-copy write from another tab is not permission to replace it.
    if (binding && copy.contentTag !== binding.contentTag && !previous
        && (copy.saveIntent || binding.fingerprint !== invitationFingerprint(copy.fields))) throw recoveryConflict({ copy });
    bind(copy);
  }

  return copy;
}

async function reserveSaveCommand({ api, copy, token, workspace, phase, guard, bind, remaining }) {
  const requestId = crypto.randomUUID();
  phase({ phase: 'reserve', domain: 'event', workingCopyId: copy.id, requestId, expectedTag: copy.contentTag,
    baseFingerprint: invitationFingerprint(copy.fields), intent: null });
  let reserved;
  try {
    reserved = (await api.reserveSave(copy.id, { requestId, fields: token.fields,
      expectedContentTag: copy.contentTag, expectedEventTag: copy.manualBaseline?.contentTag ?? null }, recoveryOptions)).data;
  } catch (error) {
    if (error.code?.startsWith('LIFECYCLE_')) throw error;
    if (error.status >= 400 && error.status < 500 && error.status !== 409) throw error;
    const verified = (await api.read(copy.id, recoveryOptions)).data;
    guard();
    if (error.status === 409 && verified.saveIntent?.requestId !== requestId) {
      if (verified.saveIntent) {
        phase({ phase: 'other-save', domain: 'working-copy', expectedTag: verified.contentTag,
          baseFingerprint: invitationFingerprint(verified.fields) });
        throw recoveryBusy();
      }
      const unchangedContent = sameFields(verified.fields, copy.fields) || sameFields(verified.fields, token.fields);
      const unchangedBaseline = verified.manualBaseline?.contentTag === copy.manualBaseline?.contentTag;
      if (remaining > 0 && unchangedContent && unchangedBaseline
          && BigInt(verified.writeRevision) > BigInt(copy.writeRevision)) {
        bind(verified);
        return { retry: verified };
      }
      if (unchangedContent && unchangedBaseline
          && BigInt(verified.writeRevision) > BigInt(copy.writeRevision)) throw recoveryUnknown();
      let event = null;
      if (verified.manualBaseline) {
        event = (await getEventById(verified.eventId, recoveryOptions)).data;
        guard();
        if (event.owner !== token.ownerId || event._id !== verified.eventId) throw recoveryUnknown();
        const snapshot = savedSnapshot(event);
        if (remaining > 0 && unchangedContent && !verified.saveIntent
            && sameSavedVersion(snapshot, workspace.confirmedSaved)
            && versionAdvanced(snapshot.contentTag, workspace.confirmedSaved.contentTag)) {
          const aligned = await alignManualBaseline(api, verified, event, guard, phase);
          bind(aligned);
          return { retry: aligned, snapshot };
        }
      }
      throw recoveryConflict({ copy: verified, event });
    }
    if (verified.saveIntent?.requestId !== requestId) throw recoveryUnknown();
    reserved = { recovery: verified, state: verified.saveIntent.state };
  }
  guard();
  return { reserved, requestId };
}

async function executeReservedSave(api, copy, intent, token, guard) {
  let result;
  try {
    result = (await api.executeSave(copy.id, { intentId: intent.id, expectedContentTag: copy.contentTag }, recoveryOptions)).data;
    guard();
  } catch (error) {
    if (error.code?.startsWith('LIFECYCLE_')) throw error;
    if (error.status >= 400 && error.status < 500 && error.status !== 409) throw error;
    const verified = (await api.read(copy.id, recoveryOptions)).data;
    guard();
    result = await reconcileIntent(api, verified, intent, token.ownerId, guard, true);
  }
  if (result.state !== 'saved') result = await reconcileIntent(api, result.recovery, intent, token.ownerId, guard, true);
  return result;
}

// One customer command, serialized by the existing coordinator. The callback
// retains the exact dispatched phase even if its acknowledgement is lost.
export async function saveEditorDraft({ api = draftRecoveryApi, writes, token, previous, workspace, onPhase, remaining = 1 }) {
  const guard = () => { if (!writes.current(token)) throw recoveryUnknown(); };
  const phase = metadata => { token = writes.advance(token, metadata); onPhase(token); };
  const bind = copy => { guard(); writes.bindRecovery(token, copy); };
  workspace = await recoverLegacySave(previous, workspace, token, guard);
  let copy = await openSaveCopy({ api, writes, token, previous, workspace, phase, guard, bind });

  let completed = null;
  if (previous?.phase === 'reserve' && !copy.saveIntent && copy.contentTag !== previous.expectedTag
      && copy.lastSave?.requestId !== previous.requestId
      && invitationFingerprint(copy.fields) !== previous.baseFingerprint) throw recoveryConflict({ copy });
  if (previous?.phase === 'reserve' && !copy.saveIntent
      && copy.contentTag === previous.expectedTag) {
    phase({ phase: 'reserve', domain: 'event', requestId: previous.requestId,
      workingCopyId: copy.id, expectedTag: copy.contentTag, baseFingerprint: invitationFingerprint(copy.fields) });
    const fenced = (await api.fence(copy.id, copy.contentTag, recoveryOptions)).data;
    guard();
    verifyWorkingFence(copy, fenced);
    copy = fenced;
    bind(copy); // Invalidate a delayed reservation before issuing a different command.
  }
  if (copy.saveIntent || previous?.intent) {
    const intent = copy.saveIntent ?? previous.intent;
    if (!previous || (intent.id !== previous.intent?.id && intent.requestId !== previous.requestId)) {
      phase({ phase: 'other-save', domain: 'working-copy', workingCopyId: copy.id,
        expectedTag: copy.contentTag, baseFingerprint: invitationFingerprint(copy.fields) });
      throw recoveryBusy();
    }
    phase({ phase: 'reconcile', domain: 'event', workingCopyId: copy.id, intent, expectedTag: copy.contentTag });
    completed = await reconcileIntent(api, copy, intent, token.ownerId, guard, true);
    copy = completed.recovery;
    bind(copy);
    if (completed.state === 'saved' && sameFields(intent.fields, canonicalSaveFields(token.fields))) return { event: completed.event, token };
  }

  // Publication/baseline metadata may advance independently. Accept metadata-only
  // changes only when both saved fields and the current owner DTO agree.
  if (workspace.confirmedSaved && copy.manualBaseline?.contentTag !== workspace.confirmedSaved.contentTag && !completed) {
    const current = (await getEventById(copy.eventId, recoveryOptions)).data;
    guard();
    const snapshot = savedSnapshot(current);
    if (current.owner !== token.ownerId || !sameSavedVersion(snapshot, workspace.confirmedSaved)
        || (snapshot.contentTag !== workspace.confirmedSaved.contentTag
          && !versionAdvanced(snapshot.contentTag, workspace.confirmedSaved.contentTag))) throw recoveryConflict();
    workspace = { ...workspace, confirmedSaved: snapshot };
    if (copy.manualBaseline?.contentTag !== snapshot.contentTag) {
      copy = await alignManualBaseline(api, copy, current, guard, phase);
      bind(copy);
    }
  }
  const reservation = await reserveSaveCommand({ api, copy, token, workspace, phase, guard, bind, remaining });
  if (reservation.retry) {
    const verified = reservation.retry;
    return saveEditorDraft({ api, writes, token, previous: null, onPhase, remaining: remaining - 1,
      workspace: { ...workspace, confirmedSaved: reservation.snapshot ?? workspace.confirmedSaved, operation: { ...workspace.operation,
        recovery: { id: verified.id, contentTag: verified.contentTag } } } });
  }
  const { reserved, requestId } = reservation;
  const intent = reserved.recovery.saveIntent;
  if (!intent || intent.requestId !== requestId || intent.reservationTag !== copy.contentTag
      || intent.eventId !== copy.eventId || intent.expectedEventTag !== (copy.manualBaseline?.contentTag ?? null)
      || !sameFields(intent.fields, canonicalSaveFields(token.fields))) throw recoveryUnknown();
  copy = reserved.recovery;
  bind(copy);
  phase({ phase: 'execute', intent, expectedTag: copy.contentTag });
  const result = await executeReservedSave(api, copy, intent, token, guard);
  if (result.state === 'superseded' && remaining > 0) {
    bind(result.recovery);
    return saveEditorDraft({ api, writes, token, previous: null, onPhase, remaining: remaining - 1,
      workspace: { ...workspace, confirmedSaved: savedSnapshot(result.event),
        operation: { ...workspace.operation, recovery: { id: result.recovery.id, contentTag: result.recovery.contentTag } } } });
  }
  verifySaveResult(result, copy, intent, token.ownerId);
  bind(result.recovery);
  return { event: result.event, token };
}
