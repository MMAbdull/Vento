import { useState } from 'react';
import { Link } from 'react-router-dom';
import { getEventById } from '../../api/eventApi';
import { useCurrentUser } from '../../auth/useCurrentUser';
import { useEditor } from '../invitation-editor/EditorContext';
import Dialog from '../../components/Dialog';
import { savedSnapshot, compareInvitationFields, readableValue } from './compareInvitationFields';

export default function RecoveryControls() {
  const { workspace, actions } = useEditor();
  const currentUser = useCurrentUser();
  const [review, setReview] = useState(null);
  const [error, setError] = useState('');
  const [checking, setChecking] = useState(false);

  async function check() {
    const captured = actions.getSnapshot();
    if (captured.operation.pending || !captured.ownership || checking) return;
    const user = currentUser.current;
    if (!user || captured.ownership.ownerId !== user.id) return;
    setChecking(true);
    setError('');
    try {
      const result = await getEventById(captured.ownership.eventId);
      const snapshot = savedSnapshot(result.data);
      if (currentUser.current !== user || actions.getSnapshot().workspaceKey !== captured.workspaceKey) return;
      setReview({ snapshot, event: result.data, workspaceKey: captured.workspaceKey, baseTag: captured.confirmedSaved?.contentTag });
    } catch (failure) { if (currentUser.current === user) setError(failure.message); }
    finally { setChecking(false); }
  }

  function accept() {
    try {
      const current = actions.getSnapshot();
      if (current.workspaceKey !== review.workspaceKey || current.confirmedSaved?.contentTag !== review.baseTag) throw new Error('Workspace changed. Check the server version again.');
      actions.reconcile(review.event);
      setReview(null);
      setError('');
    } catch (failure) { setError(failure.message); }
  }

  return <section className="auth-notice" aria-label="Saved-version recovery">
    {workspace.storageIssue === 'cleanup' && workspace.cleanupProof && <button type="button" onClick={() => {
      try { actions.retryGuestCleanup(); setError(''); } catch (failure) { setError(failure.message); }
    }}>Retry Guest Recovery Cleanup</button>}
    {workspace.ownership ? <button type="button" disabled={Boolean(workspace.operation.pending) || checking} onClick={check}>
      {checking ? 'Checking…' : 'Check Saved Version'}
    </button> : workspace.operation.uncertain && <p>
      Inspect your invitations and select an owner-verified record manually. A timed-out create may still finish; do not blindly create again.
      <Link to="/my-invitations?recover=1">Inspect My Invitations</Link>
    </p>}
    {error && <p role="alert">{error}</p>}
    {review && <Dialog title="Review server saved version" onClose={() => setReview(null)}>
      <p>This changes the saved comparison baseline only. Your current editor fields will remain untouched.</p>
      <p>Server version: {review.snapshot.contentTag.slice(-12)}</p>
      <table className="invitation-differences"><thead><tr><th>Field</th><th>Server saved</th><th>Current</th></tr></thead>
        <tbody>{compareInvitationFields(workspace.fields, review.snapshot).map(change => <tr key={change.key}>
          <th>{change.label}</th><td>{readableValue(change.previous, change.key)}</td><td>{readableValue(change.current, change.key)}</td>
        </tr>)}</tbody>
      </table>
      <button type="button" onClick={accept}>Accept Verified Saved Baseline</button>
      <button type="button" onClick={() => setReview(null)}>Cancel</button>
      {error && <p role="alert">{error}</p>}
    </Dialog>}
  </section>;
}
