import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../../auth/AuthContext';
import { draftRecoveryApi } from '../../api/draftRecoveryApi';
import { getEventById, fenceEventRevision } from '../../api/eventApi';
import { verifyFence } from '../invitation-management/eventRecoveryVerification';
import { versionAdvanced } from '../invitation-management/compareInvitationFields';
import { emptyFields } from './guestDraftStorage';
import { invitationFingerprint } from './editorWriteCoordinator';
import { useEditor } from './EditorContext';
import {
  recoverWorkingCopy, reconcileIntent, recoveryOptions, recoveryConflict,
  recoveryUnknown, sameFields, verifyWorkingFence, recoveryBusy,
} from './editorRecovery';

function recoveryCommand(operation) {
  if (operation.uncertain?.kind.startsWith('lifecycle') || operation.code?.startsWith('LIFECYCLE_')) return null;
  if (operation.uncertain) return operation.uncertain;
  return operation.status === 'conflict' && operation.lastDomain === 'working-copy' ? operation.failedCommand : null;
}

// Once per failed command, while this editor/account is active. Manual Retry
// starts another bounded verification; reconnecting never replays content.
export function useEditorRecovery(api = draftRecoveryApi) {
  const { workspace, actions } = useEditor();
  const auth = useAuth();
  const navigate = useNavigate();
  const attempted = useRef(new WeakSet());
  const [reviewState, setReviewState] = useState({ value: null, dismissed: null });
  const recover = useCallback(async () => {
    const captured = actions.getSnapshot();
    if (captured.operation.status === 'conflict' && captured.operation.review && !captured.operation.uncertain) {
      if (auth.authenticated && !auth.pending && !auth.initialLoading) setReviewState({ value: {
        ...captured.operation.review, workspaceKey: captured.workspaceKey, user: auth.user,
      }, dismissed: null });
      return false;
    }
    const uncertain = recoveryCommand(captured.operation);
    const writes = actions.writeCoordinator;
    if (!uncertain || !auth.authenticated || auth.pending || auth.initialLoading
        || uncertain.ownerId !== auth.user.id || writes.isBusy()) return false;
    attempted.current.add(uncertain);
    let token = writes.begin('recovery', auth.user.id, { uncertain: captured.operation.uncertain });
    if (!token) return false;
    const guard = () => { if (!writes.current(token)) throw recoveryUnknown(); };
    try {
      if (uncertain.domain === 'working-copy') {
        if (!uncertain.workingCopyId) {
          const copy = (await (uncertain.eventId ? api.openEvent(uncertain.eventId, recoveryOptions)
            : api.openNew(uncertain.workspaceId, recoveryOptions))).data;
          guard();
          if (copy.saveIntent) throw recoveryBusy();
          if ((uncertain.eventId && copy.eventId !== uncertain.eventId)
              || (!sameFields(copy.fields, uncertain.fields) && !sameFields(copy.fields, copy.manualBaseline?.fields ?? emptyFields()))) throw recoveryConflict({ copy });
          writes.bindRecovery(token, copy);
          return writes.confirm(token, null);
        }
        const { copy, committed } = await recoverWorkingCopy(api, uncertain, guard);
        writes.bindRecovery(token, copy);
        token = writes.advance(token, { sequence: uncertain.sequence }, { retainUncertainty: true });
        return writes.confirm(token, committed ? 'working-copy' : null);
      }
      if (uncertain.phase === 'open' || uncertain.phase === 'reserve') {
        const copy = uncertain.workingCopyId ? (await api.read(uncertain.workingCopyId, recoveryOptions)).data
          : (await (uncertain.eventId ? api.openEvent(uncertain.eventId, recoveryOptions) : api.openNew(uncertain.workspaceId, recoveryOptions))).data;
        guard();
        if (copy.saveIntent) {
          if (copy.saveIntent.requestId !== uncertain.requestId) throw recoveryBusy();
          const result = await reconcileIntent(api, copy, copy.saveIntent, auth.user.id, guard);
          writes.bindRecovery(token, result.recovery);
          if (result.state === 'saved') return actions.confirmSave(result.event, auth.user.id,
            { ...captured, revision: uncertain.sequence }, token);
          return writes.confirm(token, null);
        }
        if (!sameFields(copy.fields, uncertain.fields)
            && !sameFields(copy.fields, copy.manualBaseline?.fields ?? emptyFields())
            && invitationFingerprint(copy.fields) !== uncertain.baseFingerprint) throw recoveryConflict({ copy });
        let verified = copy;
        if (uncertain.phase === 'reserve' && copy.contentTag === uncertain.expectedTag) {
          verified = (await api.fence(copy.id, copy.contentTag, recoveryOptions)).data;
          guard();
          verifyWorkingFence(copy, verified);
        } else if (uncertain.phase === 'reserve' && copy.contentTag !== uncertain.expectedTag
            && invitationFingerprint(copy.fields) !== uncertain.baseFingerprint) throw recoveryConflict({ copy });
        writes.bindRecovery(token, verified);
        return writes.confirm(token, null);
      }
      if (!uncertain.workingCopyId || !uncertain.intent) {
        if (!uncertain.eventId || !captured.confirmedSaved) throw recoveryUnknown();
        let event = (await getEventById(uncertain.eventId, recoveryOptions)).data;
        guard();
        if (event.owner !== auth.user.id || event._id !== uncertain.eventId) throw recoveryUnknown();
        if (event.contentTag === uncertain.baseTag) {
          const response = await fenceEventRevision(event._id, event.contentTag, recoveryOptions);
          if (response.success === false) throw recoveryUnknown();
          const fenced = response.data;
          guard();
          verifyFence(fenced, event, auth.user.id);
          event = fenced;
        }
        if (!versionAdvanced(event.contentTag, uncertain.baseTag)) throw recoveryUnknown();
        const fields = { ...event, date: event.date.slice(0, 10) };
        token = writes.advance(token, { sequence: uncertain.sequence }, { retainUncertainty: true });
        if (uncertain.kind !== 'publish' && sameFields(fields, uncertain.fields)) {
          return actions.confirmSave(event, auth.user.id, { ...captured, revision: uncertain.sequence }, token);
        }
        if (!sameFields(fields, captured.confirmedSaved.fields)) throw recoveryConflict({ event });
        if (uncertain.kind === 'publish' && event.status === 'published' && !event.publication.hasUnpublishedChanges) {
          return actions.confirmPublish(event, captured, token);
        }
        return actions.acceptRecoveredBaseline(event, token);
      }
      const copy = (await api.read(uncertain.workingCopyId, recoveryOptions)).data;
      guard();
      if (copy.saveIntent && copy.saveIntent.id !== uncertain.intent.id) throw recoveryBusy();
      const result = await reconcileIntent(api, copy, uncertain.intent, auth.user.id, guard);
      writes.bindRecovery(token, result.recovery);
      if (result.state === 'saved') {
        token = writes.advance(token, { sequence: uncertain.sequence }, { retainUncertainty: true });
        const accepted = actions.confirmSave(result.event, auth.user.id,
          { ...captured, revision: uncertain.sequence }, token);
        if (accepted && !captured.ownership) navigate(`/edit/${result.event._id}`, { replace: true });
        return accepted;
      }
      // Superseded by a verified metadata barrier, not by foreign content.
      return actions.acceptRecoveredBaseline(result.event, token);
    } catch (error) {
      // Keep the original exact command receipt for a later customer Save.
      if (error.review && writes.current(token)) setReviewState({ value: { ...error.review,
        workspaceKey: captured.workspaceKey, user: auth.user }, dismissed: null });
      actions.settleRecoveryFence(token, error.message);
      return false;
    }
  }, [actions, api, auth.authenticated, auth.initialLoading, auth.pending, auth.user, navigate]);

  const source = reviewState.value ?? workspace.operation.review;
  const review = source && source !== reviewState.dismissed
    && (!source.workspaceKey || source.workspaceKey === workspace.workspaceKey)
    && (!source.user || source.user === auth.user) ? source : null;

  async function acceptReview() {
    if (!review || !auth.authenticated || auth.pending || auth.initialLoading) return;
    const captured = actions.getSnapshot();
    const writes = actions.writeCoordinator;
    let token = writes.begin('recovery', auth.user.id, { uncertain: captured.operation.uncertain });
    if (!token) return;
    const guard = () => { if (!writes.current(token)) throw recoveryUnknown(); };
    try {
      let event = review.event;
      if (event) {
        const currentEvent = (await getEventById(event._id, recoveryOptions)).data;
        guard();
        if (currentEvent.owner !== auth.user.id || currentEvent._id !== event._id) throw recoveryUnknown();
        if (currentEvent.contentTag !== event.contentTag) throw recoveryConflict({ copy: review.copy, event: currentEvent });
        event = currentEvent;
      }
      if (review.copy) {
        const current = (await api.read(review.copy.id, recoveryOptions)).data;
        guard();
        if (current.contentTag !== review.copy.contentTag) throw recoveryConflict({ copy: current });
        if (current.saveIntent) {
          if (!event) throw recoveryUnknown();
          const result = (await api.reconcileSave(current.id, { intentId: current.saveIntent.id,
            expectedContentTag: current.contentTag, resolution: 'accept-current', expectedEventTag: event.contentTag }, recoveryOptions)).data;
          guard();
          if (!['saved', 'superseded'].includes(result.state) || result.event?.contentTag !== event.contentTag) throw recoveryUnknown();
          writes.bindRecovery(token, result.recovery);
          event = result.event;
        } else {
          token = writes.advance(token, { domain: 'working-copy', workingCopyId: current.id,
            expectedTag: current.contentTag, baseFingerprint: JSON.stringify(current.fields), phase: 'fence-review' }, { retainUncertainty: true });
          const fenced = (await api.fence(current.id, current.contentTag, recoveryOptions)).data;
          guard();
          // Reuse the same exact metadata verification, including a lost response
          // being left uncertain rather than silently adopting a different copy.
          verifyWorkingFence(current, fenced);
          writes.bindRecovery(token, fenced);
        }
      } else {
        const current = (await getEventById(event._id, recoveryOptions)).data;
        guard();
        if (current.owner !== auth.user.id || current.contentTag !== event.contentTag
            || (captured.operation.uncertain && !versionAdvanced(current.contentTag, captured.operation.uncertain.baseTag))) throw recoveryUnknown();
        event = current;
      }
      const accepted = event ? actions.adoptReviewedEvent(event, token) : writes.confirm(token, null);
      if (!accepted) throw recoveryUnknown();
      setReviewState({ value: null, dismissed: source });
      if (event && !captured.ownership) navigate(`/edit/${event._id}`, { replace: true });
    } catch (error) {
      if (error.review && writes.current(token)) setReviewState({ value: { ...error.review,
        workspaceKey: captured.workspaceKey, user: auth.user }, dismissed: null });
      if (captured.operation.uncertain) actions.settleRecoveryFence(token, error.message);
      else writes.fail(token, error);
    }
  }

  const automaticCommand = recoveryCommand(workspace.operation);
  useEffect(() => {
    let cancelled = false;
    queueMicrotask(() => {
      if (!cancelled && automaticCommand && !attempted.current.has(automaticCommand)) void recover();
    });
    return () => { cancelled = true; };
  }, [automaticCommand, recover]);

  return { recover, review, acceptReview,
    closeReview: () => setReviewState({ value: null, dismissed: source }),
    checking: workspace.operation.pending?.kind === 'recovery',
    needsReview: workspace.operation.status === 'conflict'
      && (workspace.operation.lastDomain === 'working-copy' || Boolean(workspace.operation.review)),
    uncertain: Boolean(workspace.operation.uncertain) };
}
