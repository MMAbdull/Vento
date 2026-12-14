import { ApiError } from '../../api/request';
import { eventTypes } from '../invitation-editor/guestDraftStorage';

export const FIELD_LABELS = {
  eventType: 'Event type', title: 'Names / title', date: 'Date', time: 'Time',
  venue: 'Venue', message: 'Message', language: 'Language', theme: 'Theme',
};

export function editableFields(source) {
  const fields = Object.fromEntries(Object.keys(FIELD_LABELS).map(key => [key, source[key] ?? '']));
  fields.date = typeof fields.date === 'string' ? fields.date.slice(0, 10) : '';
  fields.language ||= 'en';
  fields.theme ||= 'classic-rose';
  return fields;
}

export function savedSnapshot(event) {
  const fields = editableFields(event || {});
  const tagMatch = typeof event?.contentTag === 'string' && /^v2:([a-f\d]{24}):(missing|0|[1-9]\d{0,18}):[a-f0-9]{64}$/.exec(event.contentTag);
  const publication = event?.publication;
  const validPublication = publication && typeof publication.hasPublishedVersion === 'boolean' &&
    typeof publication.hasUnpublishedChanges === 'boolean' &&
    (publication.publishedAt === null || typeof publication.publishedAt === 'string' && Number.isFinite(Date.parse(publication.publishedAt))) &&
    (publication.eventType === null || eventTypes.includes(publication.eventType)) &&
    (event.status !== 'published' || publication.hasPublishedVersion && publication.eventType);
  const valid = validPublication && event && /^[a-f\d]{24}$/i.test(event._id) &&
    tagMatch && tagMatch[1] === event._id &&
    (tagMatch[2] === 'missing' || BigInt(tagMatch[2]) <= 9223372036854775807n) &&
    ['draft', 'published', 'unpublished'].includes(event.status) &&
    Object.values(fields).every(value => typeof value === 'string') &&
    fields.eventType && eventTypes.includes(fields.eventType) && fields.title.trim() && fields.venue.trim() &&
    /^([01]\d|2[0-3]):[0-5]\d$/.test(fields.time) &&
    /^\d{4}-\d{2}-\d{2}$/.test(fields.date) &&
    Number.isFinite(new Date(fields.date).getTime()) &&
    new Date(fields.date).toISOString().slice(0, 10) === fields.date &&
    (event.status !== 'published' || (typeof event.slug === 'string' && /^[\p{L}\p{N}-]+$/u.test(event.slug))) &&
    ['ar', 'en'].includes(fields.language) && fields.theme === 'classic-rose';
  if (!valid) throw new ApiError('Saved version could not be verified. Keep your edits and check My Invitations.', { kind: 'protocol' });
  return Object.freeze({
    fields: Object.freeze(fields), eventId: event._id, contentTag: event.contentTag,
    status: event.status, slug: event.slug || '', updatedAt: event.draftSavedAt || null,
    publication: Object.freeze({ ...event.publication }),
  });
}

export function compareInvitationFields(current, saved) {
  if (!saved) return [];
  return Object.entries(FIELD_LABELS).filter(([key]) => current[key] !== saved.fields[key])
    .map(([key, label]) => ({ key, label, previous: saved.fields[key], current: current[key] }));
}

// A lifecycle/fence/protection revision is not a saved-content change.
export function sameSavedVersion(left, right) {
  return Boolean(left && right && left.eventId === right.eventId && left.status === right.status
    && left.slug === right.slug && left.updatedAt === right.updatedAt
    && Object.keys(FIELD_LABELS).every(key => left.fields[key] === right.fields[key])
    && ['hasPublishedVersion', 'hasUnpublishedChanges', 'publishedAt', 'eventType']
      .every(key => left.publication[key] === right.publication[key]));
}

export function readableValue(value, field) {
  if (value === '') return '(empty)';
  if (field === 'language') return value === 'ar' ? 'Arabic (العربية)' : 'English';
  if (field === 'theme' && value === 'classic-rose') return 'Classic Rose';
  if (field === 'eventType') return value.replaceAll('-', ' ').replace(/^./, first => first.toUpperCase());
  if (value.trim() === '') return `(whitespace: ${value.length} characters)`;
  return value.trim() !== value ? JSON.stringify(value) : value;
}

export function versionAdvanced(nextTag, previousTag) {
  const next = nextTag?.split(':');
  const previous = previousTag?.split(':');
  if (!next || !previous || next[1] !== previous[1] || next[2] === 'missing') return false;
  if (previous[2] === 'missing') return BigInt(next[2]) >= 1n;
  return BigInt(next[2]) > BigInt(previous[2]);
}
