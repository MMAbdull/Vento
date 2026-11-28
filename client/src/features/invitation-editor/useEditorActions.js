import { createEvent, updateEvent } from '../../api/eventApi';
import { ApiError } from '../../api/request';
import { useAuth } from '../../auth/AuthContext';
import { useAuthDialog } from '../../auth/AuthDialogContext';
import { useCurrentUser } from '../../auth/useCurrentUser';
import { useEditor } from './EditorContext';

export function useEditorActions() {
  const auth = useAuth();
  const { openAuth } = useAuthDialog();
  const { workspace, actions } = useEditor();
  const currentUser = useCurrentUser();

  async function save() {
    const submitted = actions.getSnapshot();
    if (submitted.operation.pending || submitted.operation.uncertain || auth.initialLoading || auth.pending) return false;
    if (!auth.authenticated) { openAuth(); return false; }
    const user = auth.user;
    if (submitted.ownership && submitted.ownership.ownerId !== user.id) return false;
    const operation = actions.beginOperation(submitted.ownership ? 'save' : 'create', user.id);
    if (!operation) return false;
    try {
      const result = submitted.ownership
        ? await updateEvent(submitted.ownership.eventId, submitted.fields, submitted.confirmedSaved?.contentTag)
        : await createEvent(submitted.fields);
      if (result?.success === false) throw new ApiError('Save was not confirmed', { kind: 'protocol' });
      if (currentUser.current !== user) throw new ApiError('Session changed; save outcome needs review', { kind: 'protocol' });
      if (!actions.confirmSave(result.data, user.id, submitted)) {
        throw new ApiError('Workspace changed; save outcome requires review', { kind: 'protocol' });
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
    disabled: Boolean(workspace.operation.pending || workspace.operation.uncertain || auth.initialLoading || auth.pending),
    error: workspace.operation.error,
  };
}
