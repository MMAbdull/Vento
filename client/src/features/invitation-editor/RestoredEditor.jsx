import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useAuth } from '../../auth/AuthContext';
import { useCurrentUser } from '../../auth/useCurrentUser';
import Dialog from '../../components/Dialog';
import { useEditor } from './EditorContext';
import { loadEditorProgress } from './editorRestoration';
import { emptyFields } from './guestDraftStorage';
import EditorPage from './EditorPage';
import { sameFields } from './editorRecovery';
import { editableFields, FIELD_LABELS, readableValue } from '../invitation-management/compareInvitationFields';

export default function RestoredEditor({ id, draft, onRetry }) {
  const { user } = useAuth();
  const currentUser = useCurrentUser();
  const { workspace, actions } = useEditor();
  const navigate = useNavigate();
  const [load, setLoad] = useState(null);
  const [error, setError] = useState('');
  const matches = draft ? workspace.restoredDraftId === id || workspace.operation.recovery?.id === id
    : workspace.ownership?.eventId === id && workspace.ownership.ownerId === user.id;
  const active = matches && (workspace.restorationChecked || workspace.operation.recovery
    || workspace.revision !== workspace.savedRevision || workspace.operation.pending || workspace.operation.uncertain);

  useEffect(() => {
    if (active) return;
    const captured = actions.getSnapshot();
    if (captured.writeBusy || captured.publicationHeld) return;
    let live = true;
    const controller = new AbortController();
    loadEditorProgress({ id, draft, ownerId: user.id, signal: controller.signal }).then(result => {
      if (!live || currentUser.current !== user) return;
      const latest = actions.getSnapshot();
      if (latest.workspaceKey !== captured.workspaceKey) return;
      const localChanged = latest.revision !== captured.revision;
      const hasLocal = latest.ownership && latest.ownership.eventId !== result.copy.eventId
        || !latest.ownership && !sameFields(latest.fields, emptyFields())
        || latest.ownership && !sameFields(latest.fields, latest.confirmedSaved.fields);
      if (result.conflict || localChanged || hasLocal || latest.operation.uncertain) {
        setLoad({ ...result, captured: latest });
        return;
      }
      if (!actions.restoreProgress({ ...result, ownerId: user.id, captured: latest })) return;
      if (draft && result.event) navigate(`/edit/${result.event._id}`, { replace: true });
    }).catch(failure => {
      if (!live || currentUser.current !== user) return;
      setError(failure.status === 404 ? 'Invitation not found or unavailable to this account.'
        : 'Unable to load your saved progress. Please try again.');
    });
    return () => { live = false; controller.abort(); };
  }, [actions, active, currentUser, draft, id, navigate, user, workspace.writeBusy, workspace.publicationHeld]);

  if (active) return <EditorPage />;
  const cancel = () => navigate(workspace.ownership ? `/edit/${workspace.ownership.eventId}` : '/my-invitations');
  function accept(fields) {
    if (currentUser.current !== user || !load) return;
    if (!actions.restoreProgress({ ...load, ownerId: user.id, captured: load.captured, fields, replace: true })) {
      setError('Your editor changed. Keep your current edits and reopen the invitation when ready.');
      return;
    }
    if (draft && load.event) navigate(`/edit/${load.event._id}`, { replace: true });
  }
  if (load) {
    const other = load.conflict && load.event ? editableFields(load.event) : workspace.fields;
    const differences = Object.keys(FIELD_LABELS).filter(key => load.fields[key] !== other[key]);
    return <Dialog title={load.conflict ? 'Choose your editing progress' : 'Replace editor workspace?'} onClose={cancel}>
      <p>Different invitation content is available. Choose what to keep editing. This does not save or publish your invitation.</p>
      {differences.length > 0 && <table className="invitation-differences"><thead><tr><th>Field</th><th>Preserved progress</th><th>{load.conflict ? 'Saved invitation' : 'Current editor'}</th></tr></thead>
        <tbody>{differences.map(key => <tr key={key}><th scope="row">{FIELD_LABELS[key]}</th>
          <td>{readableValue(load.fields[key], key)}</td><td>{readableValue(other[key], key)}</td></tr>)}</tbody></table>}
      <button onClick={() => accept(load.fields)} disabled={workspace.writeBusy}>{load.conflict ? 'Use preserved progress' : 'Replace Workspace'}</button>
      {load.conflict && load.event && <button onClick={() => accept(other)} disabled={workspace.writeBusy}>Use saved invitation</button>}
      <button onClick={cancel}>Cancel</button>
      {error && <p role="alert">{error}</p>}
    </Dialog>;
  }
  return <section className="auth-card">
    {error ? <><p role="alert">{error}</p><button onClick={onRetry}>Retry loading invitation</button></>
      : <p role="status">{workspace.writeBusy ? 'Wait for your current Save to finish before opening another invitation.' : 'Loading saved invitation…'}</p>}
    <Link to="/my-invitations">My Invitations</Link>
  </section>;
}
