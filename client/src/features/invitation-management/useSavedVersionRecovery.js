import { useRef, useState } from 'react';
import { getEventById, fenceEventRevision } from '../../api/eventApi';
import { ApiError } from '../../api/request';
import { useCurrentUser } from '../../auth/useCurrentUser';
import { useAuth } from '../../auth/AuthContext';
import { useEditor } from '../invitation-editor/EditorContext';
import { savedSnapshot, compareInvitationFields, versionAdvanced } from './compareInvitationFields';

function stableValue(value) {
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(stableValue);
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, stableValue(value[key])]));
}

function preservedState(event) {
  return stableValue(Object.fromEntries(Object.entries(event).filter(([key]) => !['contentTag', 'writeRevision'].includes(key))));
}

function verifyFence(event, previous, ownerId) {
  const snapshot = savedSnapshot(event);
  const previousRevision = previous.contentTag.split(':')[2];
  const expectedRevision = previousRevision === 'missing' ? '1' : String(BigInt(previousRevision) + 1n);
  if (event.owner !== ownerId || event._id !== previous._id || event.writeRevision !== expectedRevision ||
      snapshot.contentTag.split(':')[2] !== expectedRevision || snapshot.contentTag === previous.contentTag ||
      JSON.stringify(preservedState(event)) !== JSON.stringify(preservedState(previous))) {
    throw new ApiError('Recovery response could not be verified. Check Saved Version again.', { kind: 'protocol' });
  }
  return snapshot;
}

export function useSavedVersionRecovery() {
  const { workspace, actions } = useEditor();
  const currentUser = useCurrentUser();
  const { user } = useAuth();
  const [review, setReview] = useState(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState(null);
  const [checking, setChecking] = useState(false);
  const epoch = useRef(0);

  async function check() {
    const captured = actions.getSnapshot();
    if (captured.operation.pending || !captured.ownership || checking) return;
    const user = currentUser.current;
    if (!user || captured.ownership.ownerId !== user.id) return;
    const requestEpoch = ++epoch.current;
    setChecking(true);
    setError('');
    setNotice(null);
    try {
      const result = await getEventById(captured.ownership.eventId);
      const snapshot = savedSnapshot(result.data);
      const latest = actions.getSnapshot();
      if (requestEpoch !== epoch.current || currentUser.current !== user || latest.workspaceKey !== captured.workspaceKey ||
          latest.confirmedSaved !== captured.confirmedSaved || latest.operation !== captured.operation) return;
      if (snapshot.eventId !== captured.ownership.eventId || result.data.owner !== user.id) throw new Error('The saved invitation identity could not be verified.');
      if (snapshot.contentTag === captured.confirmedSaved.contentTag && !captured.operation.uncertain) {
        setReview(null);
        setNotice({ baseline: captured.confirmedSaved, operation: captured.operation, workspaceKey: captured.workspaceKey, user });
        return;
      }
      setReview({ snapshot, event: result.data, workspaceKey: captured.workspaceKey, user,
        baseline: captured.confirmedSaved, operation: captured.operation, phase: 'review' });
    } catch (failure) {
      const latest = actions.getSnapshot();
      if (requestEpoch === epoch.current && currentUser.current === user && latest.workspaceKey === captured.workspaceKey &&
          latest.confirmedSaved === captured.confirmedSaved && latest.operation === captured.operation) setError(failure.message);
    } finally {
      if (requestEpoch === epoch.current) setChecking(false);
    }
  }

  const visibleReview = review && review.workspaceKey === workspace.workspaceKey &&
    review.baseline === workspace.confirmedSaved && review.operation === workspace.operation &&
    review.user === user ? review : null;
  const serverChanges = visibleReview ? compareInvitationFields(visibleReview.snapshot.fields, visibleReview.baseline) : [];
  const localChanges = visibleReview ? compareInvitationFields(workspace.fields, visibleReview.snapshot) : [];
  const unresolved = Boolean(visibleReview?.operation.uncertain &&
    !versionAdvanced(visibleReview.snapshot.contentTag, visibleReview.operation.uncertain.baseTag));

  function accept() {
    if (!visibleReview || unresolved) return;
    try {
      actions.reconcile(visibleReview.event);
      setReview(null);
      setError('');
    } catch (failure) {
      setError(failure.message);
    }
  }


  const serverRevision = visibleReview?.snapshot.contentTag.split(':')[2];
  const originalRevision = visibleReview?.operation.uncertain?.baseTag?.split(':')[2];
  const canFence = Boolean(unresolved && !workspace.operation.pending && serverRevision === originalRevision &&
    (serverRevision === 'missing' || BigInt(serverRevision) < 9223372036854775806n));

  function close() {
    epoch.current++;
    setReview(null);
    setChecking(false);
  }

  async function confirmFence() {
    const target = visibleReview;
    if (!target || target.phase !== 'confirmFence' || !canFence) return;
    const latest = actions.getSnapshot();
    if (latest.operation !== target.operation || currentUser.current !== target.user) return;
    const pending = actions.beginRecoveryFence(target.user.id, target.operation.uncertain, target.snapshot.contentTag);
    if (!pending) return;
    const requestEpoch = ++epoch.current;
    setError('');
    setReview({ ...target, operation: actions.getSnapshot().operation, phase: 'fencing' });
    try {
      const result = await fenceEventRevision(target.snapshot.eventId, target.snapshot.contentTag);
      if (result?.success === false) throw new ApiError('Recovery was not confirmed', { kind: 'protocol' });
      const snapshot = verifyFence(result.data, target.event, target.user.id);
      if (!actions.settleRecoveryFence(pending)) return;
      const current = actions.getSnapshot();
      if (requestEpoch !== epoch.current || currentUser.current !== target.user ||
          current.workspaceKey !== target.workspaceKey || current.confirmedSaved !== target.baseline) return;
      setReview({ ...target, snapshot, event: result.data, operation: current.operation, phase: 'review', fenced: true });
    } catch (failure) {
      const message = failure.status === 409 ? 'Saved version changed. Check Saved Version again; no recovery request was retried.'
        : 'Recovery outcome requires review. Check Saved Version again before another recovery attempt.';
      actions.settleRecoveryFence(pending, message);
      if (requestEpoch === epoch.current && currentUser.current === target.user &&
          actions.getSnapshot().workspaceKey === target.workspaceKey) {
        setReview(null);
      }
    }
  }

  function retryCleanup() {
    try { actions.retryGuestCleanup(); setError(''); } catch (failure) { setError(failure.message); }
  }

  return { workspace, review: visibleReview, error, checking, serverChanges, localChanges, unresolved,
    notice: Boolean(notice && notice.user === user && notice.workspaceKey === workspace.workspaceKey &&
      notice.baseline === workspace.confirmedSaved && notice.operation === workspace.operation),
    canFence, check, accept, close, retryCleanup, confirmFence,
    requestFence: () => { if (canFence) setReview({ ...visibleReview, phase: 'confirmFence' }); },
  };
}
