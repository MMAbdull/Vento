import { useEffect } from 'react';
import { useAuth } from '../../auth/AuthContext';
import { draftRecoveryApi } from '../../api/draftRecoveryApi';
import { ApiError } from '../../api/request';
import { useEditor } from './EditorContext';
import { invitationFingerprint } from './editorWriteCoordinator';
import { recoveryOptions } from './editorRecovery';

// Explicit field edits only: no activity timer, page/visibility listener or mount renewal.
export function useEditorActivity(api = draftRecoveryApi) {
  const auth = useAuth();
  const recordActivity = auth.activity;
  const { actions } = useEditor();
  useEffect(() => {
    const writes = actions.writeCoordinator;
    let observed = actions.getSnapshot();
    let editAt = 0;
    let sentAt = 0;
    let scheduled = false;
    let live = true;
    async function flush() {
      scheduled = false;
      const current = actions.getSnapshot();
      const binding = current.operation.recovery;
      if (!live || !editAt || Date.now() - editAt > 5000 || document.hidden || !binding
          || current.operation.acknowledged?.['working-copy'] !== current.revision
          || binding.fingerprint !== invitationFingerprint(current.fields)
          || writes.isBusy() || writes.hasPublication() || current.operation.uncertain || current.operation.status === 'conflict') return;
      const last = binding.activityAt ? Date.parse(binding.activityAt) : 0;
      if (Date.now() - Math.max(last, sentAt) < 60000) { editAt = 0; return; }
      const token = writes.begin('working-copy-activity', auth.user.id, { workingCopyId: binding.id, expectedTag: binding.contentTag });
      if (!token) return;
      editAt = 0;
      sentAt = Date.now();
      try {
        const copy = (await api.activity(binding.id, binding.contentTag, recoveryOptions)).data;
        if (!writes.current(token) || copy.ownerId !== auth.user.id || copy.id !== binding.id
            || invitationFingerprint(copy.fields) !== binding.fingerprint || !Number.isFinite(Date.parse(copy.lastMeaningfulActivityAt))
            || ![BigInt(binding.contentTag.split(':')[2]), BigInt(binding.contentTag.split(':')[2]) + 1n].includes(BigInt(copy.writeRevision))) {
          throw new ApiError('Unable to verify editing activity', { kind: 'protocol' });
        }
        writes.bindRecovery(token, copy);
        writes.confirm(token, null);
      } catch (failure) { writes.fail(token, failure); }
    }
    function observe() {
      const current = actions.getSnapshot();
      const previous = observed;
      observed = current;
      if (current.workspaceKey !== previous.workspaceKey) { editAt = 0; return; }
      const ownerId = current.ownership?.ownerId ?? current.draftOwnerId;
      if (!auth.authenticated || auth.initialLoading || auth.pending || ownerId !== auth.user.id || document.hidden) return;
      if (current.revision !== previous.revision && invitationFingerprint(current.fields) !== invitationFingerprint(previous.fields)) {
        editAt = Date.now();
        void Promise.resolve(recordActivity?.()).catch(() => {});
      }
      if (editAt && !scheduled) {
        scheduled = true;
        queueMicrotask(() => { if (live) void flush(); });
      }
    }
    const unsubscribe = actions.subscribe(observe);
    return () => { live = false; unsubscribe(); };
  }, [actions, api, recordActivity, auth.authenticated, auth.initialLoading, auth.pending, auth.user]);
}
