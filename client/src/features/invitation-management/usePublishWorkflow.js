import { useRef, useState } from 'react';
import { getEventById, publishEvent } from '../../api/eventApi';
import { ApiError } from '../../api/request';
import { useAuth } from '../../auth/AuthContext';
import { useAuthDialog } from '../../auth/AuthDialogContext';
import { useCurrentUser } from '../../auth/useCurrentUser';
import { useEditor } from '../invitation-editor/EditorContext';
import { compareInvitationFields, savedSnapshot } from './compareInvitationFields';

export function usePublishWorkflow() {
  const auth = useAuth();
  const { openAuth } = useAuthDialog();
  const currentUser = useCurrentUser();
  const { workspace, actions } = useEditor();
  const [dialog, setDialog] = useState(null);
  const [error, setError] = useState('');
  const [checking, setChecking] = useState(false);
  const checkEpoch = useRef(0);
  const blocked = Boolean(workspace.operation.pending || workspace.operation.uncertain || auth.initialLoading || auth.pending || checking);

  async function verify(final = false) {
    const captured = actions.getSnapshot();
    if (blocked || !captured.ownership || !captured.confirmedSaved) return;
    if (!auth.authenticated) { openAuth(); return; }
    const user = auth.user;
    if (captured.ownership.ownerId !== user.id) return;
    setChecking(true);
    const epoch = ++checkEpoch.current;
    setError('');
    try {
      const result = await getEventById(captured.ownership.eventId);
      const snapshot = savedSnapshot(result.data);
      const latest = actions.getSnapshot();
      if (epoch !== checkEpoch.current || currentUser.current !== user || latest.workspaceKey !== captured.workspaceKey || latest.operation.pending || latest.operation.uncertain || latest.confirmedSaved?.contentTag !== captured.confirmedSaved.contentTag) return;
      if (snapshot.contentTag !== captured.confirmedSaved.contentTag) throw new Error('Saved version changed on the server. Check Saved Version and review it before publishing.');
      const differences = compareInvitationFields(latest.fields, snapshot);
      setDialog({ stage: final || !differences.length ? 'confirm' : 'differences', snapshot, workspaceKey: captured.workspaceKey, user });
    } catch (failure) {
      if (epoch !== checkEpoch.current) return;
      setDialog(null);
      if (['authentication', 'account'].includes(failure.kind)) openAuth();
      else if (currentUser.current === user) setError(failure.message);
    } finally { if (epoch === checkEpoch.current) setChecking(false); }
  }

  async function confirm() {
    const captured = actions.getSnapshot();
    if (blocked || dialog?.stage !== 'confirm' || !auth.authenticated || !captured.ownership) return;
    if (dialog.workspaceKey !== captured.workspaceKey || dialog.user !== auth.user || dialog.snapshot.contentTag !== captured.confirmedSaved?.contentTag) { setDialog(null); return; }
    const user = auth.user;
    if (captured.ownership.ownerId !== user.id) return;
    const operation = actions.beginOperation('publish', user.id);
    if (!operation) return;
    try {
      const result = await publishEvent(captured.ownership.eventId, dialog.snapshot.contentTag);
      if (currentUser.current !== user) throw new ApiError('Session changed; publication outcome requires review', { kind: 'protocol' });
      if (!actions.confirmPublish(result.data, captured)) throw new ApiError('Workspace changed; publication outcome requires review', { kind: 'protocol' });
      setDialog(null);
    } catch (failure) {
      actions.failOperation(operation, failure);
      setDialog(null);
      if (['authentication', 'account'].includes(failure.kind)) openAuth();
    }
  }

  return {
    dialog: dialog?.workspaceKey === workspace.workspaceKey && dialog?.user === auth.user ? dialog : null,
    error, checking, blocked, verify, confirm,
    close: () => { checkEpoch.current++; setChecking(false); setDialog(null); },
    differences: compareInvitationFields(workspace.fields, dialog?.snapshot),
  };
}
