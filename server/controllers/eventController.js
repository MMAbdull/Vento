const service = require('../services/eventService');
const { FIELDS, EventError } = require('../utils/eventVersion');

function fields(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new EventError('Invalid invitation body');
  return Object.fromEntries(FIELDS.filter(name => Object.hasOwn(body, name)).map(name => [name, body[name]]));
}

function handler(operation, status = 200) {
  return async (req, res) => {
    try {
      const data = await operation(req);
      if (data === null) return res.status(404).json({ success: false, message: 'Event not found' });
      return res.status(status).json({ success: true, data });
    } catch (error) {
      const code = error instanceof EventError ? error.statusCode : 503;
      return res.status(code).json({ success: false, message: error instanceof EventError ? error.message : 'Unable to complete invitation request' });
    }
  };
}

module.exports = {
  createEvent: handler(req => service.createEvent({ ...fields(req.body), owner: req.user.id }), 201),
  getEventById: handler(req => service.findOwnedEventById(req.params.id, req.user.id)),
  getEventBySlug: handler(req => service.findEventBySlug(req.params.slug)),
  updateEvent: handler(req => service.updateOwnedEvent(req.params.id, req.user.id, fields(req.body), req.body.expectedContentTag)),
  publishEvent: handler(req => {
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body) || Object.keys(req.body).some(key => key !== 'expectedContentTag')) throw new EventError('Publish accepts only a saved-version precondition');
    return service.publishOwnedEvent(req.params.id, req.user.id, req.body.expectedContentTag);
  }),
  listEvents: handler(req => service.listOwnedEvents(req.user.id, req.query)),
  revisionFence: handler(req => {
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body) ||
        Object.keys(req.body).some(key => key !== 'expectedContentTag')) {
      throw new EventError('Revision fence accepts only a saved-version precondition');
    }
    return service.fenceOwnedEvent(req.params.id, req.user.id, req.body.expectedContentTag);
  }),
};
