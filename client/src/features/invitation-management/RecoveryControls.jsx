import { Link } from 'react-router-dom';
import Dialog from '../../components/Dialog';
import { readableValue } from './compareInvitationFields';
import { useSavedVersionRecovery } from './useSavedVersionRecovery';

export default function RecoveryControls() {
  const { workspace, review, notice, error, checking, serverChanges, localChanges, unresolved,
    canFence, check, accept, close, retryCleanup, requestFence, confirmFence } = useSavedVersionRecovery();
  return <section className="auth-notice" aria-label="Saved-version recovery">
    {workspace.storageIssue === 'cleanup' && workspace.cleanupProof && <button type="button" onClick={retryCleanup}>Retry Guest Recovery Cleanup</button>}
    {workspace.ownership ? <button type="button" disabled={Boolean(workspace.operation.pending) || checking} onClick={check}>
      {checking ? 'Checking…' : 'Check Saved Version'}
    </button> : workspace.operation.uncertain && <p>
      Inspect your invitations and select an owner-verified record manually. A timed-out create may still finish; do not blindly create again.
      <Link to="/my-invitations?recover=1">Inspect My Invitations</Link>
    </p>}
    {notice && <p role="status">Saved version is current</p>}
    {error && !review && <p role="alert">{error}</p>}
    {review && <Dialog title="Review server saved version" onClose={() => close()}>
      <p>This changes the saved comparison baseline only. Your current editor fields will remain untouched.</p>
      <p>Server revision: {review.snapshot.contentTag.split(':')[2]} · version {review.snapshot.contentTag.slice(-12)}</p>
      {serverChanges.length ? <>
        <p>The server-saved invitation fields changed since your confirmed baseline.</p>
        <table className="invitation-differences"><thead><tr><th>Field</th><th>Previous saved</th><th>Server saved</th></tr></thead>
          <tbody>{serverChanges.map(change => <tr key={change.key}>
            <th scope="row">{change.label}</th><td>{readableValue(change.previous, change.key)}</td><td>{readableValue(change.current, change.key)}</td>
          </tr>)}</tbody>
        </table>
      </> : <p>No saved invitation fields changed. {review.snapshot.contentTag === review.baseline.contentTag
        ? 'The server version is unchanged.' : 'Only the revision or saved/publication metadata changed.'}</p>}
      {localChanges.length ? <>
        <p>Your current editor differs from the server-saved fields:</p>
        <table className="invitation-differences"><thead><tr><th>Field</th><th>Server saved</th><th>Current editor</th></tr></thead>
          <tbody>{localChanges.map(change => <tr key={change.key}>
            <th scope="row">{change.label}</th><td>{readableValue(change.previous, change.key)}</td><td>{readableValue(change.current, change.key)}</td>
          </tr>)}</tbody>
        </table>
      </> : <p>Your current editor fields match the server-saved fields; there are no field differences to display.</p>}
      {unresolved && <p role="alert">The outcome is still uncertain. A newer revision has not been verified; the timed-out request may still finish. Writes remain blocked.</p>}
      {review.fenced && <p role="status">Older-version writes are fenced. Accept this verified baseline to enable a separate manual Save. Your edits have not been saved or published.</p>}
      {canFence && review.phase === 'review' && <button type="button" onClick={requestFence}>Fence Pending Write</button>}
      {review.phase === 'confirmFence' && <div>
        <p>Recovery advances only the server revision. It does not save or publish your current edits. Confirm to invalidate older-version writes.</p>
        <button type="button" onClick={confirmFence}>Confirm Recovery Fence</button>
      </div>}
      {review.phase === 'fencing' && <p role="status">Fencing older-version writes…</p>}
      <button type="button" disabled={unresolved || Boolean(workspace.operation.pending)} onClick={accept}>Accept Verified Saved Baseline</button>
      <button type="button" onClick={() => close()}>Cancel</button>
      {error && <p role="alert">{error}</p>}
    </Dialog>}
  </section>;
}
