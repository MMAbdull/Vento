import { ApiError, transport } from './request';
import { getEventById } from './eventApi';
import { draftRecoveryApi } from './draftRecoveryApi';

const states = ['active', 'expired-recoverable', 'recovery-closed', 'protected', 'exempt-unknown'];
const validDate = value => typeof value === 'string' && Number.isFinite(Date.parse(value));
export const lifecycleError = () => new ApiError('Unable to verify draft status', { kind: 'protocol' });

export function verifyLifecycle(value, { eventId, copyId, summary = false } = {}) {
  if (value === undefined) return null; // Older compatible envelopes have no lifecycle projection.
  if (!value || !states.includes(value.state) || !['event', 'working-copy'].includes(value.authority)
      || !validDate(value.serverNow) || value.canRecover !== (value.state === 'expired-recoverable')) throw lifecycleError();
  const event = value.authority === 'event';
  if (!(event ? /^[a-f0-9]{24}$/ : /^[a-f0-9]{64}$/).test(value.authorityId)
      || (event && eventId && value.authorityId !== eventId)
      || (!event && copyId && value.authorityId !== copyId)) throw lifecycleError();
  if (['active', 'expired-recoverable', 'recovery-closed'].includes(value.state)) {
    if (!validDate(value.expiresAt) || !validDate(value.recoveryUntil)
        || Date.parse(value.recoveryUntil) - Date.parse(value.expiresAt) !== 7 * 86400000) throw lifecycleError();
  } else if (value.expiresAt !== null || value.recoveryUntil !== null) throw lifecycleError();
  let unwritable = false;
  if (!summary) {
    const tag = value.authorityContentTag;
    const match = typeof tag === 'string' && (event
      ? /^v2:([a-f0-9]{24}):(missing|0|[1-9]\d{0,18}):[a-f0-9]{64}$/
      : /^dr1:([a-f0-9]{64}):(0|[1-9]\d{0,18}):[a-f0-9]{64}$/).exec(tag);
    if (!match || match[1] !== value.authorityId
        || (match[2] !== 'missing' && BigInt(match[2]) > 9223372036854775807n)) throw lifecycleError();
    unwritable = match[2] === '9223372036854775807';
  }
  return Object.freeze({ ...value, ...(unwritable ? { unwritable: true } : {}) });
}

async function eventCommand(id, action, expectedContentTag, options) {
  const result = await transport.request(`/api/events/${encodeURIComponent(id)}/${action}`, {
    ...options, method: 'POST', body: { expectedContentTag }, protected: true, csrf: true,
  });
  if (result.success !== true || result.data?._id !== id) throw lifecycleError();
  verifyLifecycle(result.lifecycle, { eventId: id });
  return result;
}

export const lifecycleApi = {
  readEvent: getEventById,
  readCopy: (id, options) => draftRecoveryApi.read(id, options),
  activity: (id, tag, options) => eventCommand(id, 'activity', tag, options),
  recover: (status, options) => status.authority === 'event'
    ? eventCommand(status.authorityId, 'recover-draft', status.authorityContentTag, options)
    : draftRecoveryApi.recover(status.authorityId, status.authorityContentTag, options),
};
