import { ApiError } from '../../api/request';
import { createGuestDraftStorage, emptyFields } from './guestDraftStorage';
import { savedSnapshot, versionAdvanced } from '../invitation-management/compareInvitationFields';

function guestWorkspace(fields = emptyFields(), storageIssue = null) {
  return {
    fields, ownership: null, confirmedSaved: null, revision: 0, savedRevision: null,
    workspaceKey: {}, storageIssue, cleanupProof: null, operation: { pending: null, uncertain: null, error: '' },
  };
}

export function createEditorStore({ storage = createGuestDraftStorage(), initialWorkspace } = {}) {
  const recovered = initialWorkspace ? null : storage.read();
  let workspace = initialWorkspace
    ? { ...guestWorkspace(), ...initialWorkspace, workspaceKey: {} }
    : guestWorkspace(recovered.fields || emptyFields(), recovered.issue);
  const listeners = new Set();
  // Event-scoped operation receipts survive route/workspace changes, in memory only.
  const operations = new Map();
  const idleOperation = () => ({ pending: null, uncertain: null, error: '' });
  const operationKey = current => current.ownership
    ? `${current.ownership.ownerId}:${current.ownership.eventId}` : current.workspaceKey;

  function update(next) {
    workspace = next;
    listeners.forEach(listener => listener());
  }

  function editField(name, value) {
    if (!Object.hasOwn(emptyFields(), name) || typeof value !== 'string') return;
    const fields = { ...workspace.fields, [name]: value };
    const storageIssue = workspace.ownership ? workspace.storageIssue : storage.write(fields);
    update({ ...workspace, fields, revision: workspace.revision + 1, storageIssue });
  }

  function confirmSave(event, ownerId, submitted) {
    if (workspace.workspaceKey !== submitted.workspaceKey) return false;
    const snapshot = savedSnapshot(event);
    if (workspace.ownership && (workspace.ownership.ownerId !== ownerId || workspace.ownership.eventId !== event._id)) {
      throw new ApiError('Saved invitation identity could not be verified', { kind: 'protocol' });
    }
    const storageIssue = workspace.ownership ? workspace.storageIssue : storage.clearAfterSave();
    const cleanupProof = workspace.ownership ? workspace.cleanupProof
      : storageIssue === 'cleanup' ? storage.cleanupProof?.() : null;
    operations.delete(operationKey(workspace));
    operations.delete(`${ownerId}:${event._id}`);
    update({
      ...workspace, confirmedSaved: snapshot,
      ownership: { eventId: event._id, ownerId },
      savedRevision: submitted.revision, storageIssue,
      cleanupProof,
      operation: { pending: null, uncertain: null, error: '' },
    });
    return true;
  }

  function confirmPublish(event, submitted) {
    if (workspace.workspaceKey !== submitted.workspaceKey || !workspace.ownership) return false;
    const snapshot = savedSnapshot(event);
    if (snapshot.eventId !== workspace.ownership.eventId || snapshot.status !== 'published') throw new ApiError('Publication could not be confirmed', { kind: 'protocol' });
    operations.delete(operationKey(workspace));
    update({
      ...workspace, confirmedSaved: snapshot,
      operation: { pending: null, uncertain: null, error: '' },
    });
    return true;
  }

  function beginOperation(kind, ownerId) {
    if (workspace.operation.pending || workspace.operation.uncertain) return null;
    const pending = { kind, ownerId, ledgerKey: operationKey(workspace), baseTag: workspace.confirmedSaved?.contentTag || null };
    const operation = { pending, uncertain: null, error: '' };
    operations.set(pending.ledgerKey, operation);
    update({ ...workspace, operation });
    return pending;
  }

  function failOperation(pending, error) {
    if (operations.get(pending.ledgerKey)?.pending !== pending) return;
    const ambiguous = ['network', 'server', 'protocol'].includes(error.kind);
    const operation = {
      pending: null, uncertain: ambiguous ? pending : null,
      error: ambiguous ? 'Outcome is uncertain. Keep your edits and reconcile the saved version before another write.' : error.message,
    };
    operations.set(pending.ledgerKey, operation);
    if (operationKey(workspace) === pending.ledgerKey) update({ ...workspace, operation });
  }

  function reconcile(event) {
    const snapshot = savedSnapshot(event);
    const uncertain = workspace.operation.uncertain;
    if (workspace.operation.pending) throw new Error('A request is still pending.');
    if (!workspace.ownership || snapshot.eventId !== workspace.ownership.eventId) throw new Error('Choose an owner-verified invitation explicitly.');
    if (uncertain && snapshot.contentTag === uncertain.baseTag) throw new Error('The old version is unchanged. The timed-out request may still finish; publication remains blocked.');
    if (uncertain && !versionAdvanced(snapshot.contentTag, uncertain.baseTag)) throw new Error('A newer revision could not be verified. Publication remains blocked for review.');
    operations.delete(operationKey(workspace));
    update({
      ...workspace, confirmedSaved: snapshot,
      operation: { pending: null, uncertain: null, error: '' },
    });
  }

  function beginRecoveryFence(ownerId, uncertain, expectedTag) {
    if (!workspace.ownership || workspace.ownership.ownerId !== ownerId ||
        workspace.operation.pending || workspace.operation.uncertain !== uncertain || !uncertain ||
        uncertain.ownerId !== ownerId) return null;
    const pending = { kind: 'fence', ownerId, ledgerKey: operationKey(workspace), expectedTag };
    const operation = { ...workspace.operation, pending };
    operations.set(pending.ledgerKey, operation);
    update({ ...workspace, operation });
    return pending;
  }

  function settleRecoveryFence(pending, error) {
    const current = operations.get(pending.ledgerKey);
    if (current?.pending !== pending) return false;
    const operation = { ...current, pending: null, error: error ?? current.error };
    operations.set(pending.ledgerKey, operation);
    if (operationKey(workspace) === pending.ledgerKey) update({ ...workspace, operation });
    return true;
  }

  function openSaved(event, ownerId, keepFields = false) {
    if (workspace.operation.pending) throw new Error('Wait for the pending request before replacing this workspace.');
    const snapshot = savedSnapshot(event);
    if (keepFields && workspace.operation.uncertain?.ownerId !== ownerId) throw new Error('Sign in to the original account to recover this request.');
    const operation = operations.get(`${ownerId}:${snapshot.eventId}`) || idleOperation();
    if (operation.pending) throw new Error('A request for this invitation is still pending.');
    const fields = keepFields ? workspace.fields : { ...snapshot.fields };
    const storageIssue = keepFields ? storage.clearAfterSave() : null;
    update({ ...guestWorkspace(fields, storageIssue),
      ownership: { eventId: snapshot.eventId, ownerId },
      confirmedSaved: snapshot, savedRevision: keepFields ? -1 : 0,
      operation,
      cleanupProof: storageIssue === 'cleanup' ? storage.cleanupProof?.() : null,
    });
  }

  function clearPrivate() {
    if (workspace.ownership) update(guestWorkspace());
  }

  function retryGuestCleanup() {
    if (!workspace.ownership || workspace.storageIssue !== 'cleanup' || !workspace.cleanupProof) return;
    const issue = storage.retryCleanup(workspace.cleanupProof);
    if (issue === 'changed') throw new Error('The guest recovery record changed. Nothing was removed.');
    update({ ...workspace, storageIssue: issue, cleanupProof: issue ? workspace.cleanupProof : null });
  }

  return {
    getSnapshot: () => workspace,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    editField, confirmSave, confirmPublish, beginOperation, failOperation, reconcile, openSaved, clearPrivate, retryGuestCleanup,
    beginRecoveryFence, settleRecoveryFence,
    startGuest() { if (!workspace.operation.pending) update(guestWorkspace()); },
  };
}
