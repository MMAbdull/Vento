import { useEffect } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useAuth } from '../../auth/AuthContext';
import { useEditor } from './EditorContext';

export function useDraftLocator() {
  const { workspace, actions } = useEditor();
  const auth = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const id = workspace.operation.recovery?.id;
  useEffect(() => {
    if (!auth.authenticated || auth.pending || auth.initialLoading || workspace.draftOwnerId !== auth.user.id
        || workspace.ownership || workspace.writeBusy || workspace.operation.uncertain
        || workspace.operation.acknowledged?.['working-copy'] === undefined || !id) return;
    if (location.pathname !== '/') return;
    let live = true;
    // Let acknowledgement subscribers settle before changing the coordinator's
    // navigation epoch. Activity metadata must finish before the canonical URL.
    queueMicrotask(() => {
      const current = actions.getSnapshot();
      if (live && current.workspaceKey === workspace.workspaceKey && !current.writeBusy
          && !current.operation.uncertain) navigate(`/draft/${id}`, { replace: true });
    });
    return () => { live = false; };
  }, [auth.authenticated, auth.initialLoading, auth.pending, auth.user, id, location.pathname, navigate,
    actions, workspace.workspaceKey, workspace.draftOwnerId, workspace.ownership, workspace.writeBusy, workspace.operation]);
}
