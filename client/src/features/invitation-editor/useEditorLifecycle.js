import { useCallback, useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../../auth/AuthContext';
import { lifecycleApi, lifecycleError } from '../../api/lifecycleApi';
import { draftRecoveryApi } from '../../api/draftRecoveryApi';
import { fenceEventRevision } from '../../api/eventApi';
import { useEditor } from './EditorContext';
import { loadEditorProgress } from './editorRestoration';
import { equivalentLifecycleData, verifyLifecycleChange } from './editorLifecycle';
import { verifyFence } from '../invitation-management/eventRecoveryVerification';
import { versionAdvanced } from '../invitation-management/compareInvitationFields';
import { recoveryOptions, verifyWorkingFence } from './editorRecovery';

export function useEditorLifecycle() {
  const auth = useAuth();
  const { workspace, actions } = useEditor();
  const navigate = useNavigate();
  const loaded = useRef(null);
  const checked = useRef(new WeakSet());

  const refresh = useCallback(async (recover = false) => {
    const captured = actions.getSnapshot();
    const writes = actions.writeCoordinator;
    const id = captured.ownership?.eventId ?? captured.operation.recovery?.id;
    if (!id || !auth.authenticated || auth.pending || auth.initialLoading || writes.isBusy() || writes.hasPublication()) return false;
    const uncertain = captured.operation.uncertain;
    let token = writes.begin(recover ? 'lifecycle-recover' : 'lifecycle-read', auth.user.id, { uncertain });
    if (!token) return false;
    if (captured.operation.failedCommand) checked.current.add(captured.operation.failedCommand);
    const guard = () => { if (!writes.current(token)) throw lifecycleError(); };
    const read = () => loadEditorProgress({ id, draft: !captured.ownership, ownerId: auth.user.id });
    let before;
    try {
      let result = await read();
      guard();
      const command = uncertain ?? captured.operation.saveCommand;
      const receipt = result.copy.lastSave;
      const matchingReceipt = command?.intent
        ? command.intent.id === receipt?.id && command.intent.reservationTag === receipt?.reservationTag
          && command.intent.requestId === receipt?.requestId
        : command?.requestId && command.requestId === receipt?.requestId && command.expectedTag === receipt?.reservationTag;
      const acknowledgedCommand = result.reconciled && (matchingReceipt || !command && !captured.ownership);
      result = { ...result, reconciled: Boolean(acknowledgedCommand) };
      let settled = !result.copy.saveIntent && (!uncertain || result.reconciled);
      if (uncertain?.kind.startsWith('lifecycle') && uncertain.lifecycleBefore && !result.copy.saveIntent) {
        const original = uncertain.lifecycleBefore;
        let current = { data: result.event ?? result.copy, lifecycle: result.lifecycle };
        if (current.lifecycle?.authorityContentTag === original.lifecycle.authorityContentTag) {
          // Reuse the existing revision barrier to invalidate a delayed metadata write.
          if (original.lifecycle.authority === 'event') {
            const fenced = (await fenceEventRevision(result.event._id, result.event.contentTag, recoveryOptions)).data;
            guard(); verifyFence(fenced, result.event, auth.user.id);
          } else {
            const fenced = (await draftRecoveryApi.fence(result.copy.id, result.copy.contentTag, recoveryOptions)).data;
            guard(); verifyWorkingFence(result.copy, fenced);
          }
          result = await read(); guard();
          current = { data: result.event ?? result.copy, lifecycle: result.lifecycle };
        }
        settled = Boolean(current.lifecycle && equivalentLifecycleData(original, current, auth.user.id)
          && versionAdvanced(current.lifecycle.authorityContentTag, original.lifecycle.authorityContentTag));
      }
      if (uncertain && !result.reconciled && !uncertain.kind.startsWith('lifecycle')) settled = false;
      if (result.lifecycle) result.lifecycle = { ...result.lifecycle,
        unresolved: Boolean(result.copy.saveIntent || uncertain && !settled) };
      before = result.lifecycle && { data: result.event ?? result.copy, lifecycle: result.lifecycle };
      if (recover && before?.lifecycle.canRecover && !before.lifecycle.unresolved && !before.lifecycle.unwritable) {
        writes.cancelPreservation();
        token = writes.advance(token, { lifecycleBefore: before });
        const response = await lifecycleApi.recover(before.lifecycle, recoveryOptions);
        guard();
        verifyLifecycleChange(before, response, auth.user.id, true);
        result = { ...result, lifecycle: response.lifecycle,
          ...(before.lifecycle.authority === 'event' ? { event: response.data } : { copy: response.data }) };
        settled = true;
      }
      guard();
      if (result.copy && (!result.copy.saveIntent || !uncertain)) writes.bindRecovery(token, result.copy);
      if (captured.operation.status === 'conflict' && !captured.operation.code && !captured.operation.failedCommand?.kind.startsWith('lifecycle')
          && !result.reconciled) settled = false;
      const accepted = actions.acceptLifecycle(result, token, { settled });
      if (accepted && result.event && !captured.ownership && result.reconciled) navigate(`/edit/${result.event._id}`, { replace: true });
      return accepted;
    } catch (error) {
      if (!writes.current(token)) { writes.finishObservation(token); return false; }
      if (recover && before) {
        writes.fail(token, error); // Receipt retained; one bounded verification follows below.
      } else {
        actions.acceptLifecycle({ lifecycle: { state: 'unavailable', unresolved: Boolean(uncertain), error: true } }, token);
      }
      return false;
    }
  }, [actions, auth.authenticated, auth.initialLoading, auth.pending, auth.user, navigate]);

  const id = workspace.ownership?.eventId ?? workspace.operation.recovery?.id;
  const savedTag = workspace.confirmedSaved?.contentTag;
  const failure = workspace.operation.failedCommand;
  useEffect(() => {
    if (!auth.authenticated || !id || workspace.writeBusy || workspace.publicationHeld) return;
    const failed = failure && !checked.current.has(failure)
      && (failure.kind.startsWith('lifecycle') || workspace.operation.code?.startsWith('LIFECYCLE_'));
    const changedSavedProof = savedTag && workspace.lifecycle?.authority === 'event'
      && workspace.lifecycle.authorityContentTag !== savedTag;
    if (!failed && loaded.current?.key === workspace.workspaceKey && loaded.current?.id === id
        && (!changedSavedProof || loaded.current.savedTag === savedTag)) return;
    if (!failed && !changedSavedProof && workspace.lifecycle && !workspace.lifecycle.unresolved && workspace.lifecycle.authorityId === id) {
      loaded.current = { key: workspace.workspaceKey, id, savedTag };
      return;
    }
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled) return;
      loaded.current = { key: workspace.workspaceKey, id, savedTag };
      void refresh();
    });
    return () => { cancelled = true; };
  }, [auth.authenticated, failure, id, refresh, savedTag, workspace.lifecycle, workspace.operation.code, workspace.publicationHeld, workspace.workspaceKey, workspace.writeBusy]);

  return { recover: () => refresh(true), refresh: () => refresh(false) };
}
