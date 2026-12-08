import Dialog from '../../components/Dialog';
import { readableValue } from './compareInvitationFields';
import { useSavedVersionRecovery } from './useSavedVersionRecovery';

export default function RecoveryControls() {
  const { workspace, review, notice, error, checking, serverChanges, localChanges, unresolved,
    check, accept, close } = useSavedVersionRecovery();
  // Normal interrupted writes use bounded recovery in the editor. Keep explicit
  // saved-version review for genuine changes; don't expose protocol steps.
  if (workspace.operation.uncertain) return null;
  return <section className="auth-notice" aria-label="Saved-version recovery">
    {workspace.ownership ? <button type="button" disabled={Boolean(workspace.operation.pending)
      || workspace.operation.uncertain?.domain === 'working-copy' || checking} onClick={check}>
      {checking ? 'Checking…' : 'Check Saved Version'}
    </button> : null}
    {notice && <p role="status">Saved version is current</p>}
    {error && !review && <p role="alert">{error}</p>}
    {review && <Dialog title="Review server saved version" onClose={() => close()}>
      <p>This changes the saved comparison baseline only. Your current editor fields will remain untouched.</p>
      {serverChanges.length ? <>
        <p>The server-saved invitation fields changed since your confirmed baseline.</p>
        <table className="invitation-differences"><thead><tr><th>Field</th><th>Previous saved</th><th>Server saved</th></tr></thead>
          <tbody>{serverChanges.map(change => <tr key={change.key}>
            <th scope="row">{change.label}</th><td>{readableValue(change.previous, change.key)}</td><td>{readableValue(change.current, change.key)}</td>
          </tr>)}</tbody>
        </table>
      </> : <p>No saved invitation fields changed. {review.snapshot.contentTag === review.baseline.contentTag
        ? 'The server version is unchanged.' : 'Only saved-version or publication information changed.'}</p>}
      {localChanges.length ? <>
        <p>Your current editor differs from the server-saved fields:</p>
        <table className="invitation-differences"><thead><tr><th>Field</th><th>Server saved</th><th>Current editor</th></tr></thead>
          <tbody>{localChanges.map(change => <tr key={change.key}>
            <th scope="row">{change.label}</th><td>{readableValue(change.previous, change.key)}</td><td>{readableValue(change.current, change.key)}</td>
          </tr>)}</tbody>
        </table>
      </> : <p>Your current editor fields match the server-saved fields; there are no field differences to display.</p>}
      {unresolved && <p role="alert">Unable to verify saved progress. Your edits remain here; check again when connected.</p>}
      <button type="button" disabled={unresolved || Boolean(workspace.operation.pending)} onClick={accept}>Accept Verified Saved Baseline</button>
      <button type="button" onClick={() => close()}>Cancel</button>
      {error && <p role="alert">{error}</p>}
    </Dialog>}
  </section>;
}
