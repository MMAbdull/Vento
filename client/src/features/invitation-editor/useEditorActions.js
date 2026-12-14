import { saveEditorDraft } from './editorSaveWorkflow';
import { useEffect, useRef } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { ApiError } from '../../api/request';
import { useAuth } from '../../auth/AuthContext';
import { useAuthDialog } from '../../auth/AuthDialogContext';
import { useCurrentUser } from '../../auth/useCurrentUser';
import { useEditor } from './EditorContext';
import { lifecyclePaused } from './editorLifecycle';

export function useEditorActions() {
  const auth = useAuth();
  const { openAuth } = useAuthDialog();
  const { workspace, actions } = useEditor();
  const currentUser = useCurrentUser();
  const location = useLocation();
  const navigate = useNavigate();
  const saveOrigin = useRef(null);
  useEffect(() => {
    return () => { saveOrigin.current = null; };
  }, [location.key]);

  async function save() {
    const submitted = actions.getSnapshot();
    if (lifecyclePaused(submitted)) return false;
    if (submitted.operation.pending || submitted.operation.status === 'conflict' || auth.initialLoading || auth.pending) return false;
    if (!auth.authenticated) { openAuth(); return false; }
    const user = auth.user;
    if (submitted.ownership && submitted.ownership.ownerId !== user.id) return false;
    const writes = actions.writeCoordinator;
    let operation = writes.begin(submitted.ownership ? 'save' : 'create', user.id, { uncertain: submitted.operation.uncertain });
    if (!operation) return false;
    saveOrigin.current = operation;
    try {
      const result = await saveEditorDraft({ writes, token: operation,
        previous: submitted.operation.uncertain ?? submitted.operation.saveCommand,
        workspace: submitted, onPhase: next => { operation = next; } });
      if (currentUser.current !== user) throw new ApiError('Session changed; save outcome needs review', { kind: 'protocol' });
      if (!actions.confirmSave(result.event, user.id, submitted, operation)) {
        throw new ApiError('Workspace changed; save outcome requires review', { kind: 'protocol' });
      }
      if (!submitted.ownership && saveOrigin.current?.id === operation.id) {
        navigate(`/edit/${result.event._id}`, { replace: true });
      }
      return true;
    } catch (failure) {
      actions.failOperation(operation, failure);
      if (['authentication', 'account'].includes(failure.kind)) openAuth();
      return false;
    }
  }

  return {
    save,
    saving: Boolean(workspace.operation.pending && ['save', 'create'].includes(workspace.operation.pending.kind)),
    disabled: Boolean(lifecyclePaused(workspace) || workspace.writeBusy || workspace.publicationHeld || workspace.operation.pending
      || workspace.operation.status === 'conflict' || auth.initialLoading || auth.pending),
    error: workspace.operation.error,
  };
}
