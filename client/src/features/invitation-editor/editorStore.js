import { ApiError } from '../../api/request';
import { emptyFields } from './guestDraftStorage';
import { savedSnapshot, sameSavedVersion, versionAdvanced } from '../invitation-management/compareInvitationFields';
import { createEditorWriteCoordinator } from './editorWriteCoordinator';
import { lifecycleError } from '../../api/lifecycleApi';

function guestWorkspace(fields = emptyFields()) {
  return {
    fields, ownership: null, draftOwnerId: null, confirmedSaved: null, revision: 0, savedRevision: null,
    workspaceKey: {}, lifecycle: null, operation: { pending: null, uncertain: null, error: '' },
  };
}

export function createEditorStore({ initialWorkspace } = {}) {
  let workspace = initialWorkspace
    ? { ...guestWorkspace(), ...initialWorkspace, workspaceKey: {} }
    : guestWorkspace();
  const listeners = new Set();
  const writes = createEditorWriteCoordinator({ getWorkspace: () => workspace, onChange: () => update(workspace) });

  function update(next) {
    if (next.workspaceKey !== workspace.workspaceKey) writes.workspaceChanged();
    workspace = next;
    workspace = { ...workspace, operation: writes.getOperation(), writeBusy: writes.isBusy(),
      publicationHeld: writes.hasPublication(), preservationQueued: writes.hasQueuedPreservation() };
    listeners.forEach(listener => listener());
  }

  function editField(name, value) {
    if (!Object.hasOwn(emptyFields(), name) || typeof value !== 'string') return;
    if (workspace.fields[name] === value) return;
    const draftOwnerId = workspace.draftOwnerId ?? writes.authenticatedOwner();
    if (draftOwnerId && writes.authenticatedOwner() !== draftOwnerId) return;
    const fields = { ...workspace.fields, [name]: value };
    update({ ...workspace, fields, draftOwnerId, revision: workspace.revision + 1 });
  }

  function confirmSave(event, ownerId, submitted, operation) {
    if (workspace.workspaceKey !== submitted.workspaceKey) return false;
    if (operation && (!writes.current(operation) || operation.sequence !== submitted.revision)) return false;
    if (!operation && writes.isBusy()) return false;
    const snapshot = savedSnapshot(event);
    if (workspace.ownership && (workspace.ownership.ownerId !== ownerId || workspace.ownership.eventId !== event._id)) {
      throw new ApiError('Saved invitation identity could not be verified', { kind: 'protocol' });
    }
    const commit = () => {
      update({ ...workspace, confirmedSaved: snapshot, ownership: { eventId: event._id, ownerId },
        savedRevision: submitted.revision, restorationChecked: true });
    };
    const key = `${ownerId}:${event._id}`;
    if (operation) return writes.confirm(operation, 'event', commit, key);
    if (!writes.confirmDirect(ownerId, key, submitted.revision)) return false;
    commit();
    return true;
  }

  function confirmPublish(event, submitted, operation) {
    if (workspace.workspaceKey !== submitted.workspaceKey || !workspace.ownership) return false;
    if (operation && !writes.current(operation)) return false;
    const snapshot = savedSnapshot(event);
    if (snapshot.eventId !== workspace.ownership.eventId || snapshot.status !== 'published') throw new ApiError('Publication could not be confirmed', { kind: 'protocol' });
    const commit = () => update({ ...workspace, confirmedSaved: snapshot });
    if (operation) return writes.confirm(operation, 'publication', commit);
    if (writes.isBusy()) return false;
    writes.resolve(workspace.ownership.ownerId, `${workspace.ownership.ownerId}:${event._id}`);
    commit(); return true;
  }

  function beginOperation(kind, ownerId) {
    return writes.begin(kind, ownerId);
  }

  function acceptRecoveredBaseline(event, operation) {
    const snapshot = savedSnapshot(event);
    if (event.owner !== operation.ownerId || event._id !== workspace.ownership?.eventId) return false;
    return writes.confirm(operation, null, () => update({ ...workspace, confirmedSaved: snapshot }));
  }

  function refreshSavedMetadata(event, expectedTag, ownerId, lease) {
    const snapshot = savedSnapshot(event);
    if (event.owner !== ownerId || workspace.ownership?.ownerId !== ownerId
        || workspace.confirmedSaved?.contentTag !== expectedTag || workspace.operation.pending
        || workspace.operation.uncertain || !writes.current(lease)
        || !sameSavedVersion(snapshot, workspace.confirmedSaved)
        || !versionAdvanced(snapshot.contentTag, expectedTag)) return false;
    update({ ...workspace, confirmedSaved: snapshot });
    return true;
  }

  function acceptLifecycle(result, token, { settled = false } = {}) {
    if (!writes.current(token)) return false;
    const { event, copy, lifecycle } = result;
    if (copy && copy.ownerId !== token.ownerId) throw lifecycleError();
    const snapshot = event ? savedSnapshot(event) : null;
    if (event && (event.owner !== token.ownerId || (workspace.ownership && event._id !== workspace.ownership.eventId))) throw lifecycleError();
    const canAdopt = snapshot && (sameSavedVersion(snapshot, workspace.confirmedSaved)
      && (snapshot.contentTag === workspace.confirmedSaved.contentTag || versionAdvanced(snapshot.contentTag, workspace.confirmedSaved.contentTag))
      || result.reconciled && settled && !copy?.saveIntent);
    const key = canAdopt ? `${token.ownerId}:${snapshot.eventId}` : token.ledgerKey;
    return writes.finishObservation(token, () => update({ ...workspace, lifecycle,
      ...(canAdopt ? { confirmedSaved: snapshot, ownership: { ownerId: token.ownerId, eventId: snapshot.eventId } } : {}) }), settled, key);
  }

  function adoptReviewedEvent(event, operation) {
    const snapshot = savedSnapshot(event);
    if (event.owner !== operation.ownerId || (workspace.ownership && event._id !== workspace.ownership.eventId)) return false;
    return writes.confirm(operation, null, () => update({ ...workspace, confirmedSaved: snapshot,
      ownership: { ownerId: operation.ownerId, eventId: event._id }, savedRevision: -1 }), `${operation.ownerId}:${event._id}`);
  }

  function failOperation(pending, error) {
    writes.fail(pending, error);
  }

  function reconcile(event) {
    const snapshot = savedSnapshot(event);
    const uncertain = workspace.operation.uncertain;
    if (uncertain?.domain === 'working-copy') throw new Error('Verify the working-copy outcome in its own version domain.');
    if (workspace.operation.pending) throw new Error('A request is still pending.');
    if (!workspace.ownership || snapshot.eventId !== workspace.ownership.eventId) throw new Error('Choose an owner-verified invitation explicitly.');
    if (uncertain && snapshot.contentTag === uncertain.baseTag) throw new Error('The old version is unchanged. The timed-out request may still finish; publication remains blocked.');
    if (uncertain && !versionAdvanced(snapshot.contentTag, uncertain.baseTag)) throw new Error('A newer revision could not be verified. Publication remains blocked for review.');
    writes.resolve(workspace.ownership.ownerId, `${workspace.ownership.ownerId}:${snapshot.eventId}`);
    update({ ...workspace, confirmedSaved: snapshot });
  }

  function beginRecoveryFence(ownerId, uncertain, expectedTag) {
    if (!workspace.ownership || workspace.ownership.ownerId !== ownerId ||
        workspace.operation.pending || workspace.operation.uncertain !== uncertain || !uncertain ||
        uncertain.ownerId !== ownerId) return null;
    return writes.beginFence(ownerId, uncertain, expectedTag);
  }

  function settleRecoveryFence(pending, error) {
    return writes.settleFence(pending, error);
  }

  function openSaved(event, ownerId, keepFields = false) {
    if (writes.isBusy()) throw new Error('Wait for the pending request before replacing this workspace.');
    const snapshot = savedSnapshot(event);
    if (keepFields && workspace.operation.uncertain?.ownerId !== ownerId) throw new Error('Sign in to the original account to recover this request.');
    const operation = writes.getOperation(ownerId, `${ownerId}:${snapshot.eventId}`);
    if (operation.pending) throw new Error('A request for this invitation is still pending.');
    const fields = keepFields ? workspace.fields : { ...snapshot.fields };
    update({ ...guestWorkspace(fields),
      ownership: { eventId: snapshot.eventId, ownerId },
      confirmedSaved: snapshot, savedRevision: keepFields ? -1 : 0,
      operation,
    });
  }

  function clearPrivate() {
    if (workspace.ownership || workspace.draftOwnerId) {
      writes.forgetPrivate();
      update(guestWorkspace());
    }
  }

  function restoreProgress({ event, copy, lifecycle = null, ownerId, captured, fields = copy.fields, replace = false }) {
    if (copy.ownerId !== ownerId || writes.authenticatedOwner() !== ownerId || writes.isBusy() || writes.hasPublication()) return false;
    if (workspace.workspaceKey !== captured.workspaceKey || workspace.revision !== captured.revision
        || workspace.operation !== captured.operation) return false;
    const snapshot = event ? savedSnapshot(event) : null;
    if (event && (event.owner !== ownerId || event._id !== copy.eventId)) return false;
    const target = event && writes.getOperation(ownerId, `${ownerId}:${event._id}`);
    if (target && (target.pending || target.uncertain)) return false;
    const dirty = workspace.ownership
      ? Object.entries(workspace.fields).some(([name, value]) => value !== workspace.confirmedSaved.fields[name])
      : Object.entries(workspace.fields).some(([name, value]) => value !== emptyFields()[name]);
    if (dirty && !replace) return false;
    const sameSaved = snapshot && Object.entries(fields).every(([name, value]) => value === snapshot.fields[name]);
    update({ ...guestWorkspace({ ...fields }), draftOwnerId: ownerId,
      ownership: snapshot ? { ownerId, eventId: copy.eventId } : null,
      confirmedSaved: snapshot, lifecycle, savedRevision: sameSaved ? 0 : -1, restoredDraftId: copy.id, restorationChecked: true });
    if (!writes.restoreRecord(ownerId, copy, Object.entries(fields).every(([name, value]) => value === copy.fields[name]) ? 0 : null)) return false;
    update(workspace);
    return true;
  }

  function bindAccount(ownerId) {
    if (!ownerId || workspace.ownership || workspace.draftOwnerId) return;
    update({ ...workspace, draftOwnerId: ownerId });
  }

  return {
    getSnapshot: () => workspace,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    editField, confirmSave, confirmPublish, beginOperation, failOperation, reconcile, openSaved, clearPrivate, bindAccount, acceptRecoveredBaseline, refreshSavedMetadata, adoptReviewedEvent,
    beginRecoveryFence, settleRecoveryFence, restoreProgress, acceptLifecycle,
    writeCoordinator: writes,
    startGuest() {
      if (!writes.isBusy() && !writes.hasPublication()) {
        update({ ...guestWorkspace(), draftOwnerId: writes.authenticatedOwner() });
      }
    },
  };
}
