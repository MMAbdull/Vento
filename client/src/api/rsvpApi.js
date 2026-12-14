import { transport } from './request';

// Public guest submissions deliberately bypass auth state and CSRF bootstrap.
const createRSVP = (eventId, rsvpData) => transport.request(`/api/events/${encodeURIComponent(eventId)}/rsvps`, { method: 'POST', body: rsvpData });
const getRSVPsByEvent = eventId => transport.request(`/api/events/${encodeURIComponent(eventId)}/rsvps`, { protected: true });
export { createRSVP, getRSVPsByEvent };
