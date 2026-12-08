import { ApiError } from '../../api/request';
import { savedSnapshot } from './compareInvitationFields';

function stableValue(value) {
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(stableValue);
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, stableValue(value[key])]));
}

function preservedState(event) {
  return stableValue(Object.fromEntries(Object.entries(event).filter(([key]) => !['contentTag', 'writeRevision'].includes(key))));
}

export function verifyFence(event, previous, ownerId) {
  const snapshot = savedSnapshot(event);
  const previousRevision = previous.contentTag.split(':')[2];
  const expectedRevision = previousRevision === 'missing' ? '1' : String(BigInt(previousRevision) + 1n);
  if (event.owner !== ownerId || event._id !== previous._id || event.writeRevision !== expectedRevision ||
      snapshot.contentTag.split(':')[2] !== expectedRevision || snapshot.contentTag === previous.contentTag ||
      JSON.stringify(preservedState(event)) !== JSON.stringify(preservedState(previous))) {
    throw new ApiError('Recovery response could not be verified. Check Saved Version again.', { kind: 'protocol' });
  }
  return snapshot;
}

