// Focused advisory reproduction in a separate process, never imported by the app.
const { approvedUri } = require('./m4Guard.cjs');
const uri = approvedUri(process.env.VENTO_M4_TEST_URI);
if (!/^mongodb:\/\/127\.0\.0\.1:37147\/vento_m4_vento033_probe_[a-z0-9_]+$/.test(uri)) {
  throw new Error('Fresh VENTO-033 synthetic probe database required');
}
const mongoose = require('mongoose');
const { randomBytes } = require('node:crypto');
const assert = require('node:assert/strict');
(async () => {
  assert.equal(mongoose.version, '9.12.2');
  const conn = await mongoose.createConnection(uri, { sanitizeFilter: true,
    autoIndex: false, autoCreate: false, serverSelectionTimeoutMS: 2000 }).asPromise();
  const Model = conn.model('M4SanitizeProbe', new mongoose.Schema({ label: String, guard: String,
    secret: { type: String, select: false } }), 'm4_security_probes');
  const guard = randomBytes(16).toString('hex');
  const secret = randomBytes(24).toString('hex');
  let connectionSanitizeIgnored, selectorRejected = false;
  try {
    const startup = await conn.db.admin().command({ getCmdLineOpts: 1 });
    assert.equal(startup.parsed.net.bindIp, '127.0.0.1');
    assert.equal(startup.parsed.net.port, 37147);
    assert.equal((await conn.db.admin().command({ getParameter: 1, ttlMonitorEnabled: 1 })).ttlMonitorEnabled, false);
    assert.deepEqual(await conn.db.listCollections().toArray(), [], 'Refusing to reuse a nonempty probe database');
    console.log('Probe isolation verified: fresh loopback-only synthetic database, TTL off');
    await Model.create({ label: 'synthetic-only', guard, secret });
    assert.ok(await Model.findOne({ label: 'synthetic-only', guard }));
    try {
      const matched = await Model.findOne({ label: 'synthetic-only', guard: { $ne: null } });
      connectionSanitizeIgnored = !!matched;
    } catch (error) {
      // Literal comparison after sanitization correctly fails String casting.
      if (error.name !== 'CastError') throw error;
      selectorRejected = true; connectionSanitizeIgnored = false;
    }
    assert.equal(conn.get('sanitizeFilter'), true);
    const bypass = { $_internalSchemaXor: [{ guard: { $ne: null } }, { $alwaysFalse: 1 }] };
    const conditional = { $_internalSchemaCond: [{ guard: { $ne: null } }, { label: 'synthetic-only' }, { $alwaysFalse: 1 }] };
    for (const filter of [bypass, conditional, { $and: [bypass] }, { $or: [conditional] }]) {
      await assert.rejects(Model.findOne(filter).exec(), error =>
        error.name === 'MongooseError' && /\$_internalSchema(Xor|Cond) is not allowed with sanitizeFilter/.test(error.message));
    }
    const ordinary = await Model.findOne({ label: 'synthetic-only' }).lean();
    assert.equal(ordinary.secret, undefined);
    const trustedSelection = await Model.findOne({ label: 'synthetic-only' }).select('+secret').lean();
    assert.equal(trustedSelection.secret, secret, 'Intentional server-controlled login-style selection must still work');
    const projections = ['-label +secret', '-+secret', { label: { $concat: ['$secret'] } }, { label: '$secret' }];
    for (const projection of projections) {
      const result = await Model.findOne({ label: 'synthetic-only' }).select(projection).sanitizeProjection(true).lean();
      assert.ok(result);
      assert.equal(result.secret, undefined);
      assert.equal(JSON.stringify(result).includes(secret), false);
    }
  } finally { await conn.close(); }
  // Harmless named property, confined to this disposable Node process.
  let virtualPathRejected = false;
  try { new mongoose.Schema({}).virtual('__proto__.m4SyntheticProbe'); }
  catch (error) {
    if (!/special property|invalid|not allowed|reserved/i.test(error.message)) throw error;
    virtualPathRejected = true;
  }
  const virtualPrototypeWrite = Object.prototype.hasOwnProperty('m4SyntheticProbe');
  assert.equal(mongoose.version, '9.12.2');
  assert.equal(connectionSanitizeIgnored, false, 'Connection-level selector defense must hold');
  assert.equal(virtualPrototypeWrite, false, 'Virtual path must not pollute prototypes');
  console.log(JSON.stringify({ mongooseVersion: mongoose.version,
    connectionSanitizeIgnored, selectorRejected, virtualPrototypeWrite, virtualPathRejected,
    internalOperatorCases: 4, hiddenProjectionCases: 4, legitimateSelectionControlsPassed: true,
    applicationExploitDemonstrated: false }));
})().catch(() => { console.error('Focused advisory probe failed; details suppressed'); process.exitCode = 1; });
