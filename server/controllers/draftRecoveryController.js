const service = require('../services/draftRecoveryService');
const saves = require('../services/draftSaveService');
const { EventError } = require('../utils/eventVersion');
const lifecycle = require('../services/draftLifecycleService');

function handler(operation, listing = false, envelope = false) {
  return async (req, res) => {
    try {
      if (!listing && Object.keys(req.query).length) throw new EventError('Invalid working-copy query');
      const result = await operation(req);
      if (result.created !== undefined) return res.status(result.created ? 201 : 200).json({ success: true, data: result.data });
      return res.json(envelope ? { success: true, ...result } : { success: true, data: result });
    } catch (error) {
      const known = error instanceof EventError;
      return res.status(known ? error.statusCode : 503).json({ success: false,
        message: known ? error.message : 'Unable to complete working-copy request',
        ...(known && error.code ? { code: error.code } : {}) });
    }
  };
}

module.exports = {
  open: handler(req => service.open(req.user.id, req.body)),
  list: handler(req => service.list(req.user.id, req.query), true),
  read: handler(req => lifecycle.readCopy(req.params.id, req.user.id), false, true),
  update: handler(req => service.update(req.params.id, req.user.id, req.body)),
  fence: handler(req => service.fence(req.params.id, req.user.id, req.body)),
  activity: handler(req => service.activity(req.params.id, req.user.id, req.body)),
  reserveSave: handler(req => saves.reserve(req.params.id, req.user.id, req.body)),
  executeSave: handler(req => saves.execute(req.params.id, req.user.id, req.body)),
  reconcileSave: handler(req => saves.reconcile(req.params.id, req.user.id, req.body)),
  recoverDraft: handler(req => lifecycle.recoverCopy(req.params.id, req.user.id, req.body), false, true),
};
