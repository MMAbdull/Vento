import { createHash } from 'node:crypto';

// Synthetic protocol fixture; real canonical-tag behavior is tested in the backend suite.
export function eventFixture(overrides = {}, revision = 0) {
  const event = {
    _id: '0123456789abcdef01234567', owner: 'owner-a',
    eventType: 'wedding', title: 'Submitted title', date: '2027-04-02',
    time: '18:00', venue: 'Garden', message: '', language: 'en', theme: 'classic-rose',
    status: 'draft', createdAt: '2026-11-26T12:00:00.000Z', updatedAt: '2026-11-26T12:00:00.000Z',
    ...overrides, writeRevision: String(revision),
  };
  event.publication = overrides.publication || {
    hasPublishedVersion: event.status === 'published', hasUnpublishedChanges: false,
    publishedAt: null, eventType: event.status === 'published' ? event.eventType : null,
  };
  delete event.contentTag;
  const hash = createHash('sha256').update(JSON.stringify(event)).digest('hex');
  return { ...event, contentTag: `v2:${event._id}:${revision}:${hash}` };
}
