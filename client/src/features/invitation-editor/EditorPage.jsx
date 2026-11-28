import { useAuthDialog } from '../../auth/AuthDialogContext';
import { useAuth } from '../../auth/AuthContext';
import { useEditor } from './EditorContext';
import { useEditorSession } from './useEditorSession';
import { useEditorActions } from './useEditorActions';
import EditorForm from './EditorForm';
import InvitationPreview from '../invitation-preview/InvitationPreview';
import OwnerActions from '../invitation-management/OwnerActions';
import './editor.css';
import RecoveryControls from '../invitation-management/RecoveryControls';
import { compareInvitationFields } from '../invitation-management/compareInvitationFields';

export default function EditorPage() {
  const { workspace, actions } = useEditor();
  const { canView } = useEditorSession();
  const { openAuth } = useAuthDialog();
  const auth = useAuth();
  const saveAction = useEditorActions();

  if (!canView) {
    return (
      <section className="auth-card">
        <h1>Your invitation is kept in memory</h1>
        <p>Sign in to the same account to continue. Private details are hidden.</p>
        {!auth.authenticated && <button type="button" onClick={() => openAuth()}>Log in to continue</button>}
        <button type="button" className="auth-secondary" onClick={actions.startGuest}>Start a new invitation</button>
      </section>
    );
  }

  const storageMessage = workspace.storageIssue === 'cleanup'
    ? 'Your invitation was saved, but the old guest recovery copy could not be removed. Browser storage is unavailable.'
    : 'Guest recovery is unavailable or its data could not be restored. Your current edits remain in memory.';
  const event = workspace.ownership ? {
    ...workspace.confirmedSaved.fields,
    _id: workspace.ownership.eventId,
    status: workspace.confirmedSaved.status,
    slug: workspace.confirmedSaved.slug,
    publication: workspace.confirmedSaved.publication,
  } : null;

  return (
    <section className="invitation-editor" aria-label="Invitation editor">
      {workspace.storageIssue && <p className="auth-notice" role="status">{storageMessage}</p>}
      {workspace.ownership && compareInvitationFields(workspace.fields, workspace.confirmedSaved).length > 0 && (
        <p className="auth-notice" role="status">You have unsaved changes. Choose Save Changes to save them.</p>
      )}
      {workspace.confirmedSaved?.publication?.hasUnpublishedChanges && <p className="auth-notice" role="status">
        Your changes have been saved privately. Guests will continue seeing the previously published version until you publish updates.
      </p>}
      {(workspace.ownership || workspace.operation.error) && <RecoveryControls />}
      <div className="invitation-editor__workspace">
        <EditorForm
          fields={workspace.fields}
          isSaved={Boolean(workspace.ownership)}
          onChange={actions.editField}
          onSave={() => saveAction.save()}
          saving={saveAction.saving}
          disabled={saveAction.disabled}
          error={saveAction.error}
        />
        <InvitationPreview fields={workspace.fields} />
      </div>
      {event && (
        <OwnerActions
          key={workspace.ownership.eventId}
          event={event}
          onSave={() => saveAction.save()}
        />
      )}

    </section>
  );
}
