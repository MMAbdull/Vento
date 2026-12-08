const service = require('../services/draftRecoveryService');
const saves = require('../services/draftSaveService');
const { EventError } = require('../utils/eventVersion');

function handler(operation, listing = false) {
  return async (req, res) => {
    try {
      if (!listing && Object.keys(req.query).length) throw new EventError('Invalid working-copy query');
      const result = await operation(req);
      if (result.created !== undefined) return res.status(result.created ? 201 : 200).json({ success: true, data: result.data });
      return res.json({ success: true, data: result });
    } catch (error) {
      const known = error instanceof EventError;
      return res.status(known ? error.statusCode : 503).json({ success: false,
        message: known ? error.message : 'Unable to complete working-copy request' });
    }
  };
}

module.exports = {
  open: handler(req => service.open(req.user.id, req.body)),
  list: handler(req => service.list(req.user.id, req.query), true),
  read: handler(req => service.read(req.params.id, req.user.id)),
  update: handler(req => service.update(req.params.id, req.user.id, req.body)),
  fence: handler(req => service.fence(req.params.id, req.user.id, req.body)),
  activity: handler(req => service.activity(req.params.id, req.user.id, req.body)),
  reserveSave: handler(req => saves.reserve(req.params.id, req.user.id, req.body)),
  executeSave: handler(req => saves.execute(req.params.id, req.user.id, req.body)),
  reconcileSave: handler(req => saves.reconcile(req.params.id, req.user.id, req.body)),
};
