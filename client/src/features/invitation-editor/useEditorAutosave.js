import { useEffect } from 'react';
import { useAuth } from '../../auth/AuthContext';
import { draftRecoveryApi } from '../../api/draftRecoveryApi';
import { useEditor } from './EditorContext';
import { invitationFingerprint } from './editorWriteCoordinator';
import { lifecyclePaused } from './editorLifecycle';

export const PRESERVATION_TIMING = Object.freeze({ debounce: 1000, maxWait: 5000, timeoutMs: 15000 });

// Timers observe the editor; the coordinator owns requests, bindings and receipts.
export function useEditorAutosave(api = draftRecoveryApi) {
  const auth = useAuth();
  const { workspace, actions } = useEditor();

  useEffect(() => {
    const writes = actions.writeCoordinator;
    let observed = actions.getSnapshot();
    let origin = invitationFingerprint(observed.fields);
    let timer;
    let firstEditAt = null;
    let lastEditAt = null;
    let observing = false;
    let mounted = true;
    const options = { timeoutMs: PRESERVATION_TIMING.timeoutMs };

    function clearTimer() {
      clearTimeout(timer);
      timer = undefined;
    }

    function suspend(notice = null) {
      clearTimer();
      firstEditAt = null;
      lastEditAt = null;
      writes.cancelPreservation(notice);
    }

    function enqueue(current) {
      const recovery = current.operation.recovery;
      return writes.queuePreservation(auth.user.id,
        token => api.update(token.workingCopyId, token.fields, token.expectedTag, options), {
          workingCopyId: recovery?.id,
          expectedTag: recovery?.contentTag,
          open: token => token.eventId ? api.openEvent(token.eventId, options) : api.openNew(token.workspaceId, options),
        });
    }

    function arm() {
      clearTimer();
      if (!writes.hasQueuedPreservation() || writes.isBusy() || writes.hasPublication() || firstEditAt === null) return;
      const due = Math.min(lastEditAt + PRESERVATION_TIMING.debounce, firstEditAt + PRESERVATION_TIMING.maxWait);
      timer = setTimeout(() => {
        timer = undefined;
        if (!mounted || document.hidden) return;
        if (navigator.onLine === false) { suspend('offline'); return; }
        firstEditAt = null;
        lastEditAt = null;
        void writes.flushPreservation();
      }, Math.max(0, due - Date.now()));
    }

    function observe() {
      if (!mounted || observing) return;
      observing = true;
      try {
        const current = actions.getSnapshot();
        const previous = observed;
        observed = current;
        const scopeChanged = current.workspaceKey !== previous.workspaceKey
          || current.ownership?.eventId !== previous.ownership?.eventId;
        if (scopeChanged) {
          suspend();
          origin = invitationFingerprint(current.fields);
          return;
        }
        const ownerId = current.ownership?.ownerId ?? current.draftOwnerId;
        if (!auth.authenticated || auth.initialLoading || auth.pending || (ownerId && ownerId !== auth.user.id)) {
          suspend();
          return;
        }
        if (lifecyclePaused(current)) { suspend(); return; }
        if (document.hidden) { suspend('hidden'); return; }
        if (current.publicationHeld) { suspend(); return; }
        const pending = current.operation.pending;
        if (!writes.hasQueuedPreservation() && !pending) {
          firstEditAt = null;
          lastEditAt = null;
        }
        if (pending && !pending.kind.startsWith('working-copy') && pending.kind !== 'lifecycle-activity'
            && pending !== previous.operation.pending) suspend();
        if (current.operation.uncertain || current.operation.status === 'conflict'
            || (previous.operation.pending && !pending && current.operation.status === 'failed')) {
          suspend();
          return;
        }
        const fingerprint = invitationFingerprint(current.fields);
        const unchanged = fingerprint === (current.operation.recovery?.fingerprint ?? origin);
        if (unchanged) { suspend(); return; }
        const edited = current.revision !== previous.revision && invitationFingerprint(previous.fields) !== fingerprint;
        if (edited) {
          if (navigator.onLine === false) { suspend('offline'); return; }
          firstEditAt ??= Date.now();
          lastEditAt = Date.now();
          enqueue(current);
        } else if (previous.operation.uncertain && !previous.operation.uncertain.kind.startsWith('lifecycle')
            && !current.operation.uncertain && !pending
            && current.operation.status === 'confirmed') {
          firstEditAt = Date.now();
          lastEditAt = Date.now();
          enqueue(current);
        } else if (previous.operation.pending && !pending && writes.hasQueuedPreservation()) {
          // Refresh the queued precondition after an older preservation acknowledgement.
          enqueue(current);
        }
        arm();
      } finally {
        observing = false;
      }
    }

    const unsubscribe = actions.subscribe(observe);
    const visibilityChanged = () => { if (document.hidden) suspend('hidden'); };
    document.addEventListener('visibilitychange', visibilityChanged);
    return () => {
      mounted = false;
      unsubscribe();
      document.removeEventListener('visibilitychange', visibilityChanged);
      suspend();
    };
  }, [actions, api, auth.user, auth.authenticated, auth.initialLoading, auth.pending]);

  const ownerId = workspace.ownership?.ownerId ?? workspace.draftOwnerId;
  if (!auth.authenticated || (ownerId && ownerId !== auth.user.id)) return null;
  const operation = workspace.operation;
  if (operation.uncertain) return 'uncertain';
  if (operation.status === 'conflict' && operation.lastDomain === 'working-copy') return 'conflict';
  if (operation.pending?.kind.startsWith('working-copy')) return 'preserving';
  if (operation.status === 'failed' && operation.lastDomain === 'working-copy') return 'unavailable';
  if (operation.notice === 'offline') return 'offline';
  if (workspace.preservationQueued) return 'pending';
  const fingerprint = invitationFingerprint(workspace.fields);
  if (workspace.confirmedSaved && operation.acknowledged?.event === workspace.revision
      && fingerprint === invitationFingerprint(workspace.confirmedSaved.fields)) return 'saved';
  if (operation.recovery?.fingerprint === fingerprint) return 'preserved';
  if ((workspace.draftOwnerId && workspace.revision > 0)
      || (workspace.ownership && workspace.revision > workspace.savedRevision)) return 'unpreserved';
  return null;
}
