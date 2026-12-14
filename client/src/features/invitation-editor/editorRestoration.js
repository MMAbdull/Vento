import { getEventById } from '../../api/eventApi';
import { draftRecoveryApi } from '../../api/draftRecoveryApi';
import { savedSnapshot } from '../invitation-management/compareInvitationFields';
import { canonicalSaveFields, sameFields, recoveryOptions } from './editorRecovery';
import { ApiError } from '../../api/request';
import { verifyLifecycle } from '../../api/lifecycleApi';
import { verifySaveResult } from './editorRecovery';

const unavailable = () => new ApiError('Invitation not found or unavailable to this account.', { status: 404 });
const equalContent = (a, b) => sameFields(canonicalSaveFields(a), canonicalSaveFields(b));

export function restorationFields(event, copy) {
  if (!event) return { fields: copy.fields, conflict: false };
  const saved = savedSnapshot(event).fields;
  const baseline = copy.manualBaseline?.fields ?? copy.saveIntent?.fields;
  if (!baseline) return { fields: saved, conflict: !equalContent(saved, copy.fields) };
  if (equalContent(saved, baseline) || equalContent(saved, copy.fields)) return { fields: copy.fields, conflict: false };
  if (equalContent(copy.fields, baseline)) return { fields: saved, conflict: false };
  return { fields: copy.fields, conflict: true };
}

export async function loadEditorProgress({ id, draft, ownerId, api = draftRecoveryApi, eventApi = getEventById, signal }) {
  const options = { ...recoveryOptions, signal };
  let event = null;
  let lifecycle = null;
  let reconciled = false;
  if (!draft) {
    const response = await eventApi(id, options);
    event = response.data;
    lifecycle = verifyLifecycle(response.lifecycle, { eventId: id });
    if (event.owner !== ownerId || event._id !== id) throw unavailable();
    savedSnapshot(event);
  }
  const response = await (draft ? api.read(id, options) : api.openEvent(id, options));
  let copy = response.data;
  if (draft) lifecycle = verifyLifecycle(response.lifecycle, { copyId: id, eventId: copy.eventId });
  if (copy.ownerId !== ownerId) throw unavailable();
  if (!draft && copy.eventId !== id) throw unavailable();
  if (copy.saveIntent) {
    // Read/acknowledge only. Restoration never continues an Event mutation.
    const inspected = (await api.reconcileSave(copy.id, { intentId: copy.saveIntent.id,
      expectedContentTag: copy.contentTag }, options)).data;
    if (inspected.state === 'saved') { verifySaveResult(inspected, copy, copy.saveIntent, ownerId); reconciled = true; }
    copy = inspected.recovery;
    if (copy.ownerId !== ownerId) throw unavailable();
    if (inspected.event) event = inspected.event;
  }
  if (draft && (copy.manualBaseline || lifecycle?.authority === 'event') && !event) event = (await eventApi(copy.eventId, options)).data;
  if (event && copy.manualBaseline?.contentTag !== event.contentTag) {
    event = (await eventApi(copy.eventId, options)).data;
  }
  if (event) {
    if (lifecycle) {
      const current = await eventApi(copy.eventId, options);
      event = current.data;
      lifecycle = verifyLifecycle(current.lifecycle, { eventId: copy.eventId });
    }
    if (event.owner !== ownerId || event._id !== copy.eventId) throw unavailable();
    savedSnapshot(event);
  }
  if (lifecycle && lifecycle.authorityContentTag !== (lifecycle.authority === 'event' ? event?.contentTag : copy.contentTag)) throw unavailable();
  return { event, copy, lifecycle: lifecycle && { ...lifecycle, unresolved: copy.saveIntent !== null },
    reconciled, ...restorationFields(event, copy) };
}
