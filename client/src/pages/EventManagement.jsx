import { useEffect, useState } from 'react';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import { getEventById } from '../api/eventApi';
import { useAuth } from '../auth/AuthContext';
import { useAuthDialog } from '../auth/AuthDialogContext';
import RequireAuth from '../auth/RequireAuth';
import Dialog from '../components/Dialog';
import ManagedInvitation from '../features/invitation-management/ManagedInvitation';
import { useEditor } from '../features/invitation-editor/EditorContext';
import { compareInvitationFields } from '../features/invitation-management/compareInvitationFields';
import { emptyFields } from '../features/invitation-editor/guestDraftStorage';
import DraftLifecycleNotice from '../features/invitation-editor/DraftLifecycleNotice';
import { verifyLifecycle } from '../api/lifecycleApi';

function OwnedEventView() {
  const { user } = useAuth();
  const { language } = useAuthDialog();
  const { id } = useParams();
  const location = useLocation();
  const navigate = useNavigate();
  const { workspace, actions } = useEditor();
  const [event, setEvent] = useState(null);
  const [lifecycle, setLifecycle] = useState(null);
  const [error, setError] = useState('');
  const [confirm, setConfirm] = useState(false);
  const recover = new URLSearchParams(location.search).get('recover') === '1';

  useEffect(() => {
    let active = true;
    getEventById(id).then(result => { if (active) {
      setLifecycle(verifyLifecycle(result.lifecycle, { eventId: id })); setEvent(result.data);
    } })
      .catch(failure => { if (active) setError(failure.message); });
    return () => { active = false; };
  }, [id, user]);

  function adopt() {
    try {
      if (workspace.ownership?.eventId === id && workspace.ownership.ownerId === user.id && !recover) {
        navigate(`/edit/${id}`);
        return;
      }
      actions.openSaved(event, user.id, recover);
      navigate(`/edit/${id}`);
    } catch (failure) { setError(failure.message); setConfirm(false); }
  }

  function reopen() {
    if (!recover && workspace.ownership?.eventId === id && workspace.ownership.ownerId === user.id) {
      navigate(`/edit/${id}`);
      return;
    }
    if (recover || workspace.ownership || compareInvitationFields(workspace.fields, { fields: emptyFields() }).length) setConfirm(true);
    else adopt();
  }

  if (!event) return <p role={error ? 'alert' : 'status'}>{error || 'Loading event...'}</p>;
  return <>
    <DraftLifecycleNotice status={lifecycle} language={event.language === 'ar' ? 'ar' : language} />
    <button type="button" onClick={reopen} disabled={Boolean(workspace.operation.pending)}>
      {recover ? 'Recover Selected Invitation' : 'Edit invitation'}
    </button>
    {error && <p role="alert">{error}</p>}
    <ManagedInvitation event={event} />
    {confirm && <Dialog title={recover ? 'Confirm manual invitation recovery' : 'Replace editor workspace?'} onClose={() => setConfirm(false)}>
      <p>{recover ? 'You selected this owner-verified record. Keep your current edits and use this record as the saved baseline. This does not prove exactly-once creation.' : 'Opening another saved invitation replaces the editor workspace. Unsaved customer edits will be lost; the guest recovery copy is not overwritten.'}</p>
      <button type="button" onClick={adopt}>{recover ? 'Confirm Recovery' : 'Replace Workspace'}</button>
      <button type="button" onClick={() => setConfirm(false)}>Cancel</button>
    </Dialog>}
  </>;
}

export default function EventManagement() {
  const { user } = useAuth();
  const { id } = useParams();
  const { openAuth } = useAuthDialog();
  return <RequireAuth onAuthenticate={() => openAuth()}><OwnedEventView key={`${user?.id}-${id}`} /></RequireAuth>;
}
