import { lifecycleError, verifyLifecycle } from '../../api/lifecycleApi';
import { savedSnapshot, sameSavedVersion, versionAdvanced } from '../invitation-management/compareInvitationFields';

export function lifecyclePaused(workspace) {
  return Boolean(workspace.lifecycle?.unresolved || workspace.lifecycle?.unwritable
    || ['expired-recoverable', 'recovery-closed', 'unavailable'].includes(workspace.lifecycle?.state));
}

export function equivalentLifecycleData(previous, result, ownerId) {
  if (previous.lifecycle.authority === 'event') {
    return result.data?.owner === ownerId && sameSavedVersion(savedSnapshot(previous.data), savedSnapshot(result.data));
  }
  const withoutMetadata = copy => JSON.stringify(Object.fromEntries(Object.entries(copy)
    .filter(([key]) => !['contentTag', 'writeRevision', 'lastMeaningfulActivityAt'].includes(key))));
  return result.data?.ownerId === ownerId && withoutMetadata(previous.data) === withoutMetadata(result.data);
}

export function verifyLifecycleChange(previous, result, ownerId, recovery = false) {
  const status = verifyLifecycle(result.lifecycle, { eventId: previous.data.eventId ?? previous.data._id,
    copyId: previous.data.id });
  if (!status || status.authority !== previous.lifecycle.authority || !equivalentLifecycleData(previous, result, ownerId)) throw lifecycleError();
  const before = previous.lifecycle.authorityContentTag;
  const after = status.authorityContentTag;
  const beforeRevision = before.split(':')[2] === 'missing' ? 0n : BigInt(before.split(':')[2]);
  const afterRevision = after.split(':')[2] === 'missing' ? 0n : BigInt(after.split(':')[2]);
  if (recovery ? !versionAdvanced(after, before) || status.state !== 'active'
    : afterRevision < beforeRevision || afterRevision > beforeRevision + 1n || (afterRevision === beforeRevision && after !== before)) throw lifecycleError();
  return status;
}
