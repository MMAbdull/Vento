import { createHash } from 'node:crypto';
import { emptyFields, invitationFields } from '../features/invitation-editor/guestDraftStorage';
import { canonicalSaveFields } from '../features/invitation-editor/editorRecovery';

const response = (data, status = 200) => ({ ok: status < 400, status, json: async () => data });
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const clone = value => structuredClone(value);

// HTTP protocol double, not MongoDB evidence. Event effects are delegated to the
// existing scenario handler and recorded separately from actual HTTP requests.
export function draftProtocolMock({ owner, eventId, dispatch, getEvent }) {
  let copy;
  let event;
  let workspaceKey;
  const eventWrites = [];
  function change(changes = {}) {
    copy = { ...copy, ...changes, writeRevision: String(Number(copy.writeRevision) + 1) };
    copy.contentTag = `dr1:${copy.id}:${copy.writeRevision}:${hash(copy)}`;
    return clone(copy);
  }
  const result = (state, saved = event) => response({ success: true, data: { state, recovery: clone(copy), event: saved ? clone(saved) : null } });
  function acknowledge() {
    const intent = copy.saveIntent;
    change({ saveIntent: null, manualBaseline: { fields: invitationFields(event), contentTag: event.contentTag },
      lastSave: { id: intent.id, requestId: intent.requestId, reservationTag: intent.reservationTag,
        contentHash: intent.contentHash, expectedEventTag: intent.expectedEventTag,
        eventId, eventTag: event.contentTag, outcome: 'saved', acknowledgedAt: new Date().toISOString() } });
    return result('saved');
  }
  async function handle(url, options) {
    const path = new URL(url, 'http://test.local').pathname;
    if (!path.startsWith('/api/draft-recovery')) return null;
    const body = options.body ? JSON.parse(options.body) : {};
    if (path === '/api/draft-recovery' && options.method === 'GET') {
      return response({ success: true, data: { items: [], nextCursor: null, ownerId: owner() } });
    }
    if (path.endsWith('/open')) {
      if (!copy || (body.eventId && copy.eventId !== body.eventId) || (body.workspaceKey && body.workspaceKey !== workspaceKey)) {
        workspaceKey = body.workspaceKey;
        const saved = body.eventId ? (await (await dispatch('/api/events/' + body.eventId, { ...options, method: 'GET', body: undefined })).json()).data : null;
        event = saved;
        if (saved) eventId = saved._id;
        copy = { id: 'a'.repeat(64), ownerId: owner(), eventId, scopeKind: saved ? 'existing' : 'new', schemaVersion: 1,
          fields: saved ? invitationFields(saved) : emptyFields(),
          manualBaseline: saved ? { contentTag: saved.contentTag, fields: invitationFields(saved) } : null,
          writeRevision: '0', createdAt: '2026-12-06T12:00:00.000Z', updatedAt: '2026-12-06T12:00:00.000Z',
          lastMeaningfulActivityAt: null, saveIntent: null };
        copy.contentTag = `dr1:${copy.id}:0:${hash(copy)}`;
      }
      return response({ success: true, data: clone(copy) });
    }
    if (!copy) return response({}, 404);
    if (options.method === 'GET') return response({ success: true, data: clone(copy) });
    if (body.expectedContentTag !== copy.contentTag) return response({ message: 'Conflict' }, 409);
    if (path.endsWith('/revision-fence')) return response({ success: true, data: change() });
    if (path.endsWith('/activity')) return response({ success: true,
      data: change({ lastMeaningfulActivityAt: new Date().toISOString() }) });
    if (options.method === 'PUT') return response({ success: true, data: change({ fields: body.fields }) });
    if (path.endsWith('/save-intent')) {
      if (copy.saveIntent) return response({ message: 'Pending Save' }, 409);
      const fields = canonicalSaveFields(body.fields);
      const intent = { id: hash([copy.id, body.requestId, copy.contentTag]), requestId: body.requestId,
        reservationTag: copy.contentTag, eventId, kind: copy.manualBaseline ? 'update' : 'create',
        expectedEventTag: body.expectedEventTag, expectedRevision: body.expectedEventTag?.split(':')[2] ?? null,
        baseline: copy.manualBaseline, fields, contentHash: hash(fields), state: 'reserved' };
      change({ saveIntent: intent, fields: body.fields });
      return result('reserved');
    }
    if (path.endsWith('/save')) {
      const intent = copy.saveIntent;
      if (!intent) return result(copy.lastSave?.outcome ?? 'uncertain');
      if (intent.kind === 'create' && event) return acknowledge();
      change({ saveIntent: { ...intent, state: 'attempted' } });
      const eventPath = intent.kind === 'create' ? '/api/events' : '/api/events/' + eventId;
      const eventOptions = { ...options, method: intent.kind === 'create' ? 'POST' : 'PUT', body: JSON.stringify({ ...intent.fields,
        ...(intent.kind === 'update' ? { expectedContentTag: intent.expectedEventTag } : {}) }) };
      eventWrites.push([eventPath, eventOptions]);
      const saved = await dispatch(eventPath, eventOptions);
      if (!saved.ok) return saved;
      const payload = await saved.json();
      if (payload.success === false || !payload.data?._id) return saved;
      event = { ...payload.data, owner: owner(), _id: eventId };
      return acknowledge();
    }
    if (path.endsWith('/reconcile-save')) {
      if (!copy.saveIntent) {
        if (body.intentId === null && body.resolution === 'accept-current') {
          const current = getEvent?.() ?? event;
          change({ manualBaseline: { contentTag: current.contentTag, fields: invitationFields(current) } });
          return result('baseline-accepted', current);
        }
        return result(copy.lastSave?.outcome ?? 'uncertain', event);
      }
      let current = copy.scopeKind === 'existing' ? getEvent?.() ?? event : event;
      if (body.resolution === 'fence' && current?.contentTag === copy.saveIntent.expectedEventTag) {
        const fencePath = '/api/events/' + eventId + '/revision-fence';
        const fenceOptions = { ...options, body: JSON.stringify({ expectedContentTag: current.contentTag }) };
        eventWrites.push([fencePath, fenceOptions]);
        const fenced = await dispatch(fencePath, fenceOptions);
        if (!fenced.ok) return fenced;
        const fencedBody = await fenced.json();
        if (fencedBody.success === false) return fenced;
        current = fencedBody.data;
        event = current;
      }
      if (body.resolution === 'accept-current') {
        const intent = copy.saveIntent;
        change({ saveIntent: null, manualBaseline: { contentTag: current.contentTag, fields: invitationFields(current) },
          lastSave: { ...intent, outcome: 'superseded', eventTag: current.contentTag } });
        event = current;
        return result('superseded');
      }
      if (current && hash(invitationFields(current)) === hash(copy.saveIntent.fields)
          && (copy.saveIntent.kind === 'create' || BigInt(current.writeRevision ?? '-1') > BigInt(copy.saveIntent.expectedRevision === 'missing' ? '-1' : copy.saveIntent.expectedRevision))) {
        event = current;
        return acknowledge();
      }
      const state = current?.contentTag !== copy.saveIntent.expectedEventTag && current ? 'conflict'
        : copy.saveIntent.state === 'reserved' ? 'reserved' : 'uncertain';
      return result(state, current);
    }
    throw new Error('Unexpected draft protocol test request');
  }
  return { handle, eventWrites, getCopy: () => copy, change };
}
