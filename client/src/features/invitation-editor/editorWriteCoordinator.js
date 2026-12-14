import { ApiError } from '../../api/request';
import { emptyFields, invitationFields } from './guestDraftStorage';

export const invitationFingerprint = fields => JSON.stringify(invitationFields(fields));

const uncertainMessage = 'Connection interrupted — your changes are still in this editor. Checking saved progress is required.';
const idle = Object.freeze({ pending: null, uncertain: null, error: '', status: 'idle',
  recovery: null, recoveryScopeId: null, notice: null, acknowledged: Object.freeze({}) });
const ambiguous = error => ['network', 'server', 'protocol', 'timeout', 'aborted', 'stale'].includes(error?.kind)
  || ['AbortError', 'TimeoutError'].includes(error?.name);
const workingTag = (tag, id) => {
  const match = typeof tag === 'string' && /^dr1:([a-f0-9]{64}):(0|[1-9]\d{0,18}):[a-f0-9]{64}$/.exec(tag);
  return match && match[1] === id && BigInt(match[2]) <= 9223372036854775807n ? BigInt(match[2]) : null;
};

// Operation metadata only. Editable fields are read from the editor and copied only at dispatch.
export function createEditorWriteCoordinator({ getWorkspace, onChange = () => {} }) {
  const owners = new Map();
  let session;
  let navigation;
  let epoch = 0;
  let serial = 0;
  let active = true;
  let inFlight = null;
  let queued = null;
  let publication = null;
  let unmanagedOwner = null;
  const keyOf = workspace => workspace.ownership
    ? `${workspace.ownership.ownerId}:${workspace.ownership.eventId}` : workspace.workspaceKey;
  const ownerOf = () => getWorkspace().ownership?.ownerId ?? getWorkspace().draftOwnerId ?? session?.user?.id ?? unmanagedOwner;
  const record = (owner, key) => owners.get(owner)?.get(key) ?? idle;

  function put(owner, key, value) {
    if (!owners.has(owner)) owners.set(owner, new Map());
    owners.get(owner).set(key, Object.freeze(value));
  }

  function permitted(ownerId) {
    const workspaceOwner = getWorkspace().ownership?.ownerId ?? getWorkspace().draftOwnerId;
    return active && (!session || (!session.blocked && session.user?.id === ownerId))
      && (!workspaceOwner || workspaceOwner === ownerId);
  }

  function current(token) {
    const workspace = getWorkspace();
    return permitted(token.ownerId) && token.epoch === epoch && token.workspaceKey === workspace.workspaceKey
      && token.ledgerKey === keyOf(workspace);
  }

  function invalidate(notify = true) {
    epoch++;
    queued = null;
    publication = null;
    if (inFlight) {
      const previous = record(inFlight.ownerId, inFlight.ledgerKey);
      if (previous.pending === inFlight) {
        put(inFlight.ownerId, inFlight.ledgerKey, { ...previous, uncertain: previous.uncertain ?? inFlight,
          status: 'uncertain', error: uncertainMessage });
      }
    }
    if (notify) onChange();
  }

  function begin(kind, ownerId, { uncertain = null, expectedTag, workingCopyId, workspaceId } = {}) {
    const workspace = getWorkspace();
    const previous = record(ownerId, keyOf(workspace));
    if (kind === 'working-copy' && workingTag(expectedTag, workingCopyId) === null) return null;
    if (!permitted(ownerId) || inFlight || previous.pending
        || (previous.status === 'conflict' && kind !== 'recovery' && !kind.startsWith('lifecycle'))
        || (previous.uncertain && previous.uncertain !== uncertain)
        || (publication && (kind !== 'publish' || !current(publication)))) return null;
    if (['save', 'create'].includes(kind)) queued = null;
    unmanagedOwner = ownerId;
    const token = Object.freeze({ id: ++serial, kind, ownerId, ledgerKey: keyOf(workspace),
      priorStatus: previous.status, priorError: previous.error,
      workspaceKey: workspace.workspaceKey, epoch, sequence: workspace.revision, savedSequence: workspace.savedRevision,
      domain: kind.startsWith('working-copy') ? 'working-copy' : 'event',
      baseTag: kind.startsWith('working-copy') ? expectedTag ?? null : workspace.confirmedSaved?.contentTag ?? null,
      expectedTag, workingCopyId, workspaceId, baseFingerprint: previous.recovery?.fingerprint,
      eventId: workspace.ownership?.eventId ?? null,
      fields: Object.freeze(invitationFields(workspace.fields)) });
    inFlight = token;
    put(ownerId, token.ledgerKey, { ...previous, pending: token, error: '', status: 'pending' });
    onChange();
    return token;
  }

  function fail(token, error) {
    const previous = record(token.ownerId, token.ledgerKey);
    if (previous.pending !== token) {
      if (inFlight === token) { inFlight = null; onChange(); }
      return false;
    }
    // An authoritative rejection remains a rejection even if it expired the session.
    // Transport interruption and a late success cannot establish cancellation.
    const rejected = error?.status >= 400 && error.status < 500 && error.status !== 408;
    const unknown = !rejected && (!current(token) || ambiguous(error));
    const retained = previous.uncertain === token && rejected ? null : previous.uncertain;
    put(token.ownerId, token.ledgerKey, { ...previous, pending: null,
      uncertain: retained ?? (unknown ? token : null),
      status: unknown ? 'uncertain' : error?.status === 409 ? 'conflict' : 'failed', lastDomain: token.domain,
      review: error.review ?? null,
      failedCommand: token,
      code: error.code ?? null,
      error: unknown ? uncertainMessage : error?.message || 'Request failed' });
    if (inFlight === token) inFlight = null;
    onChange();
    return true;
  }

  // Replace only request metadata. The captured editable fields/sequence never change.
  function advance(token, metadata, { retainUncertainty = false } = {}) {
    const previous = record(token.ownerId, token.ledgerKey);
    if (previous.pending !== token || !current(token)) throw new ApiError('Editing session changed', { kind: 'stale' });
    const next = Object.freeze({ ...token, ...metadata });
    inFlight = next;
    put(token.ownerId, token.ledgerKey, { ...previous, pending: next, uncertain: retainUncertainty ? previous.uncertain : null,
      ...(['save', 'create'].includes(next.kind) ? { saveCommand: next } : {}) });
    onChange();
    return next;
  }

  function recoveryScope(token) {
    const previous = record(token.ownerId, token.ledgerKey);
    const scope = previous.recoveryScopeId ?? crypto.randomUUID();
    put(token.ownerId, token.ledgerKey, { ...previous, recoveryScopeId: scope });
    return scope;
  }

  function confirm(token, domain, commit, nextKey = token.ledgerKey) {
    const previous = record(token.ownerId, token.ledgerKey);
    if (previous.pending !== token) {
      if (inFlight === token) { inFlight = null; onChange(); }
      return false;
    }
    if (!current(token)) {
      fail(token, new ApiError('Obsolete write response', { kind: 'stale' }));
      return false;
    }
    inFlight = null;
    owners.get(token.ownerId)?.delete(token.ledgerKey);
    if (nextKey !== token.ledgerKey) queued = null;
    put(token.ownerId, nextKey, { ...idle, status: 'confirmed',
      recovery: previous.recovery, recoveryScopeId: previous.recoveryScopeId,
      acknowledged: Object.freeze({
        ...previous.acknowledged, ...(domain ? { [domain]: domain === 'publication' ? token.savedSequence : token.sequence } : {}),
      }),
    });
    if (commit) commit();
    else onChange();
    return true;
  }

  function confirmDirect(ownerId, key, sequence) {
    if (inFlight || record(ownerId, key).uncertain) return false;
    unmanagedOwner = ownerId;
    put(ownerId, key, { ...idle, status: 'confirmed', acknowledged: Object.freeze({ event: sequence }) });
    return true;
  }

  // Read-only lifecycle observations cannot erase an unresolved mutation receipt.
  function finishObservation(token, commit, settled = false, nextKey = token.ledgerKey) {
    const previous = record(token.ownerId, token.ledgerKey);
    if (previous.pending !== token) {
      if (inFlight === token) { inFlight = null; onChange(); }
      return false;
    }
    if (inFlight === token) inFlight = null;
    if (!current(token)) { put(token.ownerId, token.ledgerKey, { ...previous, pending: null }); onChange(); return false; }
    if (nextKey !== token.ledgerKey) owners.get(token.ownerId)?.delete(token.ledgerKey);
    put(token.ownerId, nextKey, { ...previous, pending: null,
      uncertain: settled ? null : previous.uncertain,
      status: settled ? 'confirmed' : token.priorStatus,
      error: settled ? '' : token.priorError,
      ...(settled ? { failedCommand: null, review: null, saveCommand: null, code: null } : {}) });
    if (commit) commit(); else onChange();
    return true;
  }

  function resolve(ownerId, key, domain = 'event') {
    const previous = record(ownerId, key);
    if (inFlight || previous.pending) throw new Error('A request is still pending.');
    if (previous.uncertain && previous.uncertain.domain !== domain) throw new Error('Verify the working-copy outcome in its own version domain.');
    put(ownerId, key, { ...previous, pending: null, uncertain: null, error: '', status: 'confirmed' });
  }

  function beginFence(ownerId, uncertain, expectedTag) {
    const previous = record(ownerId, keyOf(getWorkspace()));
    if (!uncertain || uncertain.ownerId !== ownerId || uncertain.domain !== 'event' || previous.uncertain !== uncertain) return null;
    return begin('fence', ownerId, { uncertain, expectedTag });
  }

  function settleFence(token, error) {
    const previous = record(token.ownerId, token.ledgerKey);
    if (previous.pending !== token) {
      if (inFlight === token) { inFlight = null; onChange(); }
      return false;
    }
    const valid = current(token);
    put(token.ownerId, token.ledgerKey, { ...previous, pending: null,
      status: previous.uncertain ? 'uncertain' : 'conflict', error: error ?? previous.error });
    if (inFlight === token) inFlight = null;
    onChange();
    return valid;
  }

  function holdPublication(ownerId) {
    if (publication) return current(publication) && publication.ownerId === ownerId ? publication : null;
    const workspace = getWorkspace();
    const previous = record(ownerId, keyOf(workspace));
    if (!permitted(ownerId) || inFlight || previous.pending || previous.uncertain || previous.status === 'conflict') return null;
    publication = Object.freeze({ ownerId, workspaceKey: workspace.workspaceKey, ledgerKey: keyOf(workspace), epoch });
    onChange();
    return publication;
  }

  function releasePublication(token) {
    if (publication !== token) return;
    // Releasing a dialog never flushes a queued write.
    publication = null;
    onChange();
  }

  function queuePreservation(ownerId, run, { workingCopyId, expectedTag, open } = {}) {
    const workspace = getWorkspace();
    const previous = record(ownerId, keyOf(workspace));
    if (!permitted(ownerId) || previous.uncertain || previous.status === 'conflict' || typeof run !== 'function'
        || (workingTag(expectedTag, workingCopyId) === null && typeof open !== 'function')) return false;
    const workspaceId = previous.recoveryScopeId ?? (open ? crypto.randomUUID() : null);
    put(ownerId, keyOf(workspace), { ...previous, recoveryScopeId: workspaceId, notice: null });
    queued = { ownerId, workspaceKey: workspace.workspaceKey, ledgerKey: keyOf(workspace), epoch,
      workingCopyId, expectedTag, workspaceId, open, run };
    onChange();
    return true;
  }

  function cancelPreservation(notice = null) {
    const ownerId = ownerOf();
    const key = keyOf(getWorkspace());
    const previous = record(ownerId, key);
    const changed = Boolean(queued) || previous.notice !== notice;
    queued = null;
    if (!changed) return;
    put(ownerId, key, { ...previous, notice });
    onChange();
  }

  function bindRecovery(token, copy) {
    if (!current(token)) throw new ApiError('Editing session changed', { kind: 'stale' });
    const previous = record(token.ownerId, token.ledgerKey);
    put(token.ownerId, token.ledgerKey, { ...previous, recovery: Object.freeze({
      id: copy.id, contentTag: copy.contentTag, fingerprint: invitationFingerprint(copy.fields),
      activityAt: copy.lastMeaningfulActivityAt ?? null,
    }) });
  }

  function verifyPreservation(copy, token) {
    const acknowledgedRevision = workingTag(copy?.contentTag, token.workingCopyId);
    const expectedRevision = workingTag(token.expectedTag, token.workingCopyId);
    if (copy?.id !== token.workingCopyId || acknowledgedRevision !== expectedRevision + 1n
        || copy.writeRevision !== String(acknowledgedRevision)
        || invitationFingerprint(copy.fields ?? {}) !== invitationFingerprint(token.fields)) {
      throw new ApiError('Working copy was not confirmed', { kind: 'protocol' });
    }
  }

  async function flushPreservation() {
    if (!queued || inFlight || publication) return false;
    const request = queued;
    if (!current(request)) {
      queued = null;
      return false;
    }
    queued = null;
    let token = begin(request.workingCopyId ? 'working-copy' : 'working-copy-open', request.ownerId, request);
    if (!token) { queued = request; return false; }
    try {
      if (!request.workingCopyId) {
        const opened = await request.open(token);
        if (!current(token)) throw new ApiError('Obsolete initialization', { kind: 'stale' });
        const copy = opened?.data;
        if (opened?.success !== true || workingTag(copy?.contentTag, copy?.id) === null
            || (token.eventId ? copy.eventId !== token.eventId : copy.scopeKind !== 'new')) {
          throw new ApiError('Working copy identity could not be verified', { kind: 'protocol' });
        }
        const fingerprint = invitationFingerprint(copy.fields);
        if (copy.saveIntent !== null || (fingerprint !== invitationFingerprint(token.fields)
            && fingerprint !== invitationFingerprint(copy.manualBaseline?.fields ?? emptyFields())
            && fingerprint !== invitationFingerprint(getWorkspace().confirmedSaved?.fields ?? emptyFields()))) {
          throw new ApiError('Different editing progress exists on the server. Review is required.', { status: 409, kind: 'http' });
        }
        bindRecovery(token, copy);
        if (fingerprint === invitationFingerprint(token.fields)) return confirm(token, 'working-copy');
        token = Object.freeze({ ...token, kind: 'working-copy', workingCopyId: copy.id,
          expectedTag: copy.contentTag, baseTag: copy.contentTag });
        inFlight = token;
        const previous = record(token.ownerId, token.ledgerKey);
        put(token.ownerId, token.ledgerKey, { ...previous, pending: token });
        onChange();
      }
      const response = await request.run(token);
      const copy = response?.data;
      if (response?.success !== true) throw new ApiError('Working copy was not confirmed', { kind: 'protocol' });
      verifyPreservation(copy, token);
      if (!current(token)) throw new ApiError('Obsolete preservation', { kind: 'stale' });
      bindRecovery(token, copy);
      return confirm(token, 'working-copy');
    } catch (error) {
      fail(token, error);
      return false;
    }
  }

  return {
    begin, fail, confirm, confirmDirect, finishObservation, resolve, beginFence, settleFence, current,
    advance, recoveryScope, bindRecovery,
    forgetPrivate() {
      invalidate(false);
      owners.clear();
    },
    restoreRecord(ownerId, copy, acknowledgedSequence) {
      if (!permitted(ownerId) || inFlight || publication) return false;
      const workspace = getWorkspace();
      const previous = record(ownerId, keyOf(workspace));
      if (previous.pending || previous.uncertain) return false;
      const intent = copy.saveIntent;
      const uncertain = intent ? Object.freeze({ ownerId, workspaceKey: workspace.workspaceKey,
        ledgerKey: keyOf(workspace), epoch, kind: intent.kind === 'create' ? 'create' : 'save', domain: 'event',
        phase: 'execute', workingCopyId: copy.id, expectedTag: copy.contentTag, intent, requestId: intent.requestId,
        eventId: copy.eventId, baseTag: intent.expectedEventTag, sequence: -1, fields: Object.freeze({ ...intent.fields }) }) : null;
      put(ownerId, keyOf(workspace), { ...idle, uncertain, status: uncertain ? 'uncertain' : 'confirmed',
        error: uncertain ? uncertainMessage : '',
        recovery: Object.freeze({ id: copy.id, contentTag: copy.contentTag, fingerprint: invitationFingerprint(copy.fields),
          activityAt: copy.lastMeaningfulActivityAt ?? null }),
        acknowledged: acknowledgedSequence === null ? {} : { 'working-copy': acknowledgedSequence } });
      return true;
    },
    holdPublication, releasePublication, queuePreservation, flushPreservation, cancelPreservation,
    authenticatedOwner: () => session?.user?.id ?? null,
    getOperation: (owner = ownerOf(), key = keyOf(getWorkspace())) => record(owner, key),
    isBusy: () => Boolean(inFlight),
    hasPublication: () => Boolean(publication),
    hasQueuedPreservation: () => Boolean(queued),
    workspaceChanged: () => invalidate(false),
    syncEnvironment(user, blocked, locationKey) {
      if (session?.user === user && session?.blocked === blocked && navigation === locationKey) return;
      session = { user, blocked };
      navigation = locationKey;
      invalidate();
    },
    activate() { active = true; },
    deactivate() {
      active = false;
      invalidate();
    },
  };
}
