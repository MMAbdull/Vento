import { getEventById } from '../../api/eventApi';
import { draftRecoveryApi } from '../../api/draftRecoveryApi';
import { savedSnapshot } from '../invitation-management/compareInvitationFields';
import { canonicalSaveFields, sameFields, recoveryOptions } from './editorRecovery';
import { ApiError } from '../../api/request';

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
  if (!draft) {
    event = (await eventApi(id, options)).data;
    if (event.owner !== ownerId || event._id !== id) throw unavailable();
    savedSnapshot(event);
  }
  let copy = (await (draft ? api.read(id, options) : api.openEvent(id, options))).data;
  if (copy.ownerId !== ownerId) throw unavailable();
  if (!draft && copy.eventId !== id) throw unavailable();
  if (copy.saveIntent) {
    // Read/acknowledge only. Restoration never continues an Event mutation.
    const inspected = (await api.reconcileSave(copy.id, { intentId: copy.saveIntent.id,
      expectedContentTag: copy.contentTag }, options)).data;
    copy = inspected.recovery;
    if (copy.ownerId !== ownerId) throw unavailable();
    if (inspected.event) event = inspected.event;
  }
  if (draft && copy.manualBaseline && !event) event = (await eventApi(copy.eventId, options)).data;
  if (event && copy.manualBaseline?.contentTag !== event.contentTag) {
    event = (await eventApi(copy.eventId, options)).data;
  }
  if (event) {
    if (event.owner !== ownerId || event._id !== copy.eventId) throw unavailable();
    savedSnapshot(event);
  }
  return { event, copy, ...restorationFields(event, copy) };
}
