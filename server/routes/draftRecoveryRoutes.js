const router = require('express').Router();
const authenticate = require('../middleware/authMiddleware');
const controller = require('../controllers/draftRecoveryController');
const csrf = (req, res, next) => req.app.locals.csrf.validate(req, res, next);

router.use(authenticate);
router.post('/open', csrf, controller.open);
router.get('/', controller.list);
router.get('/:id', controller.read);
router.put('/:id', csrf, controller.update);
router.post('/:id/revision-fence', csrf, controller.fence);
router.post('/:id/activity', csrf, controller.activity);
router.post('/:id/recover-draft', csrf, controller.recoverDraft);
router.post('/:id/save-intent', csrf, controller.reserveSave);
router.post('/:id/save', csrf, controller.executeSave);
router.post('/:id/reconcile-save', csrf, controller.reconcileSave);

module.exports = router;
