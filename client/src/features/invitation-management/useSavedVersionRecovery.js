import { useRef, useState } from 'react';
import { getEventById } from '../../api/eventApi';
import { useCurrentUser } from '../../auth/useCurrentUser';
import { useAuth } from '../../auth/AuthContext';
import { useEditor } from '../invitation-editor/EditorContext';
import { savedSnapshot, compareInvitationFields, versionAdvanced } from './compareInvitationFields';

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
    if (captured.operation.pending || captured.operation.uncertain?.domain === 'working-copy'
        || !captured.ownership || checking) return;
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


  function close() {
    epoch.current++;
    setReview(null);
    setChecking(false);
  }

  return { workspace, review: visibleReview, error, checking, serverChanges, localChanges, unresolved,
    notice: Boolean(notice && notice.user === user && notice.workspaceKey === workspace.workspaceKey &&
      notice.baseline === workspace.confirmedSaved && notice.operation === workspace.operation),
    check, accept, close,
  };
}
