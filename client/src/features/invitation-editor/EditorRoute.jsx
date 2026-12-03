import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { getEventById } from '../../api/eventApi';
import { ApiError } from '../../api/request';
import { useAuth } from '../../auth/AuthContext';
import { useAuthDialog } from '../../auth/AuthDialogContext';
import RequireAuth from '../../auth/RequireAuth';
import { useCurrentUser } from '../../auth/useCurrentUser';
import Dialog from '../../components/Dialog';
import { compareInvitationFields, savedSnapshot } from '../invitation-management/compareInvitationFields';
import { useEditor } from './EditorContext';
import EditorPage from './EditorPage';
import { emptyFields } from './guestDraftStorage';

function SavedEditor({ id, onRetry }) {
  const { user } = useAuth();
  const currentUser = useCurrentUser();
  const { workspace, actions } = useEditor();
  const navigate = useNavigate();
  const [load, setLoad] = useState({ event: null, error: '' });
  const [error, setError] = useState('');
  const isActive = workspace.ownership?.eventId === id && workspace.ownership.ownerId === user.id;

  useEffect(() => {
    if (isActive) return;
    let active = true;
    const captured = actions.getSnapshot();
    getEventById(id).then(result => {
      if (!active || currentUser.current !== user) return;
      const latest = actions.getSnapshot();
      if (latest.workspaceKey !== captured.workspaceKey) return;
      const snapshot = savedSnapshot(result.data);
      if (snapshot.eventId !== id) throw new Error('The requested invitation could not be verified.');
      if (result.data.owner !== user.id) throw new ApiError('Invitation unavailable to this account', { status: 404 });
      const needsReplacement = latest.ownership || latest.operation.pending || latest.operation.uncertain ||
        compareInvitationFields(latest.fields, { fields: emptyFields() }).length > 0;
      if (needsReplacement) setLoad({ event: result.data, error: '' });
      else actions.openSaved(result.data, user.id);
    }).catch(failure => {
      if (!active || currentUser.current !== user || actions.getSnapshot().workspaceKey !== captured.workspaceKey) return;
      const message = failure.status === 404 ? 'Invitation not found or unavailable to this account.'
        : failure.status === 403 ? 'This account cannot access the invitation.'
          : 'Unable to load the saved invitation. Please try again.';
      setLoad({ event: null, error: message });
    });
    return () => { active = false; };
  }, [actions, currentUser, id, isActive, user]);

  if (isActive) return <EditorPage />;
  if (load.error) return <section className="auth-card">
    <p role="alert">{load.error}</p>
    <button type="button" onClick={onRetry}>Retry loading invitation</button>
    <Link to="/my-invitations">My Invitations</Link>
  </section>;
  if (!load.event) return <p role="status">Loading saved invitation…</p>;

  function cancel() {
    navigate(workspace.ownership?.ownerId === user.id ? `/edit/${workspace.ownership.eventId}` : '/');
  }

  function replace() {
    try {
      actions.openSaved(load.event, user.id);
    } catch (failure) {
      setError(failure.message);
    }
  }

  return <Dialog title="Replace editor workspace?" onClose={cancel}>
    <p>Opening another saved invitation replaces the editor workspace. Unsaved customer edits will be lost; the guest recovery copy is not overwritten.</p>
    {error && <p role="alert">{error}</p>}
    <button type="button" disabled={Boolean(workspace.operation.pending)} onClick={replace}>Replace Workspace</button>
    <button type="button" onClick={cancel}>Cancel</button>
  </Dialog>;
}

function NewEditor() {
  const { workspace, actions } = useEditor();
  const navigate = useNavigate();
  if (!workspace.ownership) return <EditorPage />;
  return <section className="auth-card">
    <h1>Start a new invitation?</h1>
    <p>This replaces the existing editor workspace. Unsaved customer edits will be lost.</p>
    <button type="button" disabled={Boolean(workspace.operation.pending)} onClick={actions.startGuest}>Start a new invitation</button>
    <button type="button" onClick={() => navigate(`/edit/${workspace.ownership.eventId}`)}>Return to existing invitation</button>
  </section>;
}

export default function EditorRoute() {
  const { id } = useParams();
  const { user } = useAuth();
  const { openAuth } = useAuthDialog();
  const [attempt, setAttempt] = useState(0);
  if (id === undefined) return <NewEditor />;
  return <RequireAuth onAuthenticate={() => openAuth()}>
    {/^[a-f\d]{24}$/i.test(id)
      ? <SavedEditor key={`${user?.id}:${id}:${attempt}`} id={id.toLowerCase()} onRetry={() => setAttempt(value => value + 1)} />
      : <p role="alert">Invalid invitation ID.</p>}
  </RequireAuth>;
}
