import { useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { useAuth } from '../../auth/AuthContext';
import { useAuthDialog } from '../../auth/AuthDialogContext';
import RequireAuth from '../../auth/RequireAuth';
import { useEditor } from './EditorContext';
import EditorPage from './EditorPage';
import RestoredEditor from './RestoredEditor';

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
  const { id, draftId } = useParams();
  const { user } = useAuth();
  const { openAuth } = useAuthDialog();
  const [attempt, setAttempt] = useState(0);
  if (id === undefined && draftId === undefined) return <NewEditor />;
  const locator = id ?? draftId;
  const valid = id ? /^[a-f\d]{24}$/i.test(id) : /^[a-f\d]{64}$/i.test(draftId);
  return <RequireAuth onAuthenticate={() => openAuth()}>
    {valid ? <RestoredEditor key={user?.id + ':' + locator + ':' + attempt} id={locator.toLowerCase()}
      draft={Boolean(draftId)} onRetry={() => setAttempt(value => value + 1)} />
      : <p role="alert">Invalid invitation ID.</p>}
  </RequireAuth>;
}
