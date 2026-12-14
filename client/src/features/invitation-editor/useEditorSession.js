import { useAuth } from '../../auth/AuthContext';
import { useEditor } from './EditorContext';

// Integration policy belongs outside the auth-independent editor state owner.
export function useEditorSession() {
  const auth = useAuth();
  const { workspace, actions } = useEditor();
  const ownerId = workspace.ownership?.ownerId ?? workspace.draftOwnerId;
  const canView = !ownerId || (auth.authenticated && ownerId === auth.user.id);

  return { canView, clearPrivate: actions.clearPrivate };
}
