import { ApiError, transport } from './request';
import { emptyFields, invitationFields } from '../features/invitation-editor/guestDraftStorage';
import { savedSnapshot } from '../features/invitation-management/compareInvitationFields';

const idPattern = /^[a-f0-9]{64}$/;
const eventPattern = /^[a-f0-9]{24}$/;
const states = ['reserved', 'attempted', 'saved', 'uncertain', 'conflict', 'superseded', 'baseline-accepted'];
const invalid = () => new ApiError('Working-copy response could not be verified', { kind: 'protocol' });
const stringFields = fields => fields && Object.keys(fields).length === 8
  && Object.keys(emptyFields()).every(key => typeof fields[key] === 'string');

function verifyCopy(copy, expectedId, expectedEvent) {
  const tag = typeof copy?.contentTag === 'string' && /^dr1:([a-f0-9]{64}):(0|[1-9]\d{0,18}):[a-f0-9]{64}$/.exec(copy.contentTag);
  if (!copy || !idPattern.test(copy.id) || !eventPattern.test(copy.eventId)
      || (expectedId && copy.id !== expectedId) || (expectedEvent && copy.eventId !== expectedEvent)
      || copy.schemaVersion !== 1 || !['new', 'existing'].includes(copy.scopeKind) || !stringFields(copy.fields)
      || !tag || tag[1] !== copy.id || tag[2] !== copy.writeRevision || BigInt(tag[2]) > 9223372036854775807n
      || !Number.isFinite(Date.parse(copy.createdAt)) || !Number.isFinite(Date.parse(copy.updatedAt))) throw invalid();
  if (copy.manualBaseline !== null) {
    const baselineTag = copy.manualBaseline?.contentTag;
    if (!stringFields(copy.manualBaseline?.fields) || typeof baselineTag !== 'string'
        || !new RegExp(`^v2:${copy.eventId}:(missing|0|[1-9]\\d{0,18}):[a-f0-9]{64}$`).test(baselineTag)) throw invalid();
    const baselineRevision = baselineTag.split(':')[2];
    if (baselineRevision !== 'missing' && BigInt(baselineRevision) > 9223372036854775807n) throw invalid();
  }
  if (copy.saveIntent !== null && (!copy.saveIntent || !idPattern.test(copy.saveIntent.id)
      || copy.saveIntent.eventId !== copy.eventId || !['reserved', 'attempted'].includes(copy.saveIntent.state)
      || !stringFields(copy.saveIntent.fields))) throw invalid();
  return copy;
}

export function createDraftRecoveryApi(client = transport) {
  async function call(path, { method = 'GET', body, id, eventId, protocol = false, ...options } = {}) {
    const result = await client.request('/api/draft-recovery' + path, { ...options, method, body, protected: true, csrf: method !== 'GET' });
    if (result?.success !== true) throw invalid();
    if (!protocol) verifyCopy(result.data, id, eventId);
    else {
      if (!states.includes(result.data?.state)) throw invalid();
      const copy = verifyCopy(result.data.recovery, id);
      if (['saved', 'superseded', 'baseline-accepted'].includes(result.data.state) && !result.data.event) throw invalid();
      if (result.data.event !== null) {
        const snapshot = savedSnapshot(result.data.event);
        if (snapshot.eventId !== copy.eventId) throw invalid();
      }
    }
    return result; // An uncertain/conflict protocol state is never promoted into a Save acknowledgement here.
  }

  const route = id => '/' + encodeURIComponent(id);
  return {
    openNew: (workspaceKey, options) => call('/open', { ...options, method: 'POST', body: { workspaceKey } }),
    openEvent: (eventId, options) => call('/open', { ...options, eventId, method: 'POST', body: { eventId } }),
    read: (id, options) => call(route(id), { ...options, id }),
    activity: (id, expectedContentTag, options) => call(route(id) + '/activity', {
      ...options, id, method: 'POST', body: { expectedContentTag },
    }),
    recover: (id, expectedContentTag, options) => call(route(id) + '/recover-draft', {
      ...options, id, method: 'POST', body: { expectedContentTag },
    }),
    update: (id, fields, expectedContentTag, options) => call(route(id), { ...options, id, method: 'PUT',
      body: { fields: invitationFields(fields), expectedContentTag } }),
    fence: (id, expectedContentTag, options) => call(route(id) + '/revision-fence', { ...options, id, method: 'POST', body: { expectedContentTag } }),
    reserveSave: (id, { requestId, fields, expectedContentTag, expectedEventTag }, options) => call(route(id) + '/save-intent', {
      ...options, id, protocol: true, method: 'POST', body: { requestId, fields: invitationFields(fields), expectedContentTag, expectedEventTag },
    }),
    executeSave: (id, { intentId, expectedContentTag, continueFirstCreate }, options) => call(route(id) + '/save', {
      ...options, id, protocol: true, method: 'POST', body: { intentId, expectedContentTag,
        ...(continueFirstCreate === undefined ? {} : { continueFirstCreate }) },
    }),
    reconcileSave: (id, { intentId, expectedContentTag, resolution, expectedEventTag }, options) => call(route(id) + '/reconcile-save', {
      ...options, id, protocol: true, method: 'POST', body: { intentId, expectedContentTag,
        ...(resolution === undefined ? {} : { resolution }), ...(expectedEventTag === undefined ? {} : { expectedEventTag }) },
    }),
    async list({ limit = 20, cursor = null, ...options } = {}) {
      const result = await client.request(`/api/draft-recovery?limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`, { ...options, protected: true });
      const page = result?.data;
      if (result?.success !== true || !Array.isArray(page?.items) || !(page.nextCursor === null || typeof page.nextCursor === 'string')
          || !page.items.every(item => item && idPattern.test(item.id) && eventPattern.test(item.eventId)
            && typeof item.title === 'string' && ['new', 'existing'].includes(item.scopeKind))) throw invalid();
      return result;
    },
  };
}

export const draftRecoveryApi = createDraftRecoveryApi();
