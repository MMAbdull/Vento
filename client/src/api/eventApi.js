import { ApiError, transport } from './request';

export const createEvent = body => transport.request('/api/events', { method: 'POST', body, protected: true, csrf: true });
export const getEventById = (id, options = {}) => transport.request(`/api/events/${encodeURIComponent(id)}`, { ...options, protected: true });
export const getEventBySlug = slug => transport.request(`/api/events/slug/${encodeURIComponent(slug)}`);
export const updateEvent = (id, fields, expectedContentTag) => transport.request(`/api/events/${encodeURIComponent(id)}`, {
  method: 'PUT', body: { ...fields, expectedContentTag }, protected: true, csrf: true,
});
export const publishEvent = (id, expectedContentTag) => transport.request(`/api/events/${encodeURIComponent(id)}/publish`, {
  method: 'PUT', body: { expectedContentTag }, protected: true, csrf: true,
});
export const fenceEventRevision = (id, expectedContentTag, options = {}) => transport.request(`/api/events/${encodeURIComponent(id)}/revision-fence`, {
  ...options, method: 'POST', body: { expectedContentTag }, protected: true, csrf: true,
});
export async function listEvents(cursor = null) {
  const result = await transport.request(`/api/events?limit=20${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`, { protected: true });
  const page = result?.data;
  if (!page || !Array.isArray(page.items) || !(page.nextCursor === null || typeof page.nextCursor === 'string') ||
    !page.items.every(item => item && /^[a-f\d]{24}$/i.test(item._id) && typeof item.title === 'string' &&
      ['draft', 'published', 'unpublished'].includes(item.status) && (item.date === undefined || typeof item.date === 'string'))) {
    throw new ApiError('Invitation list could not be verified', { kind: 'protocol' });
  }
  return result;
}
