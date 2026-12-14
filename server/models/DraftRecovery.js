const mongoose = require('mongoose');
const { validateManualFields } = require('../utils/draftRecoveryValidation');
const { canonicalLifecycle } = require('../utils/draftLifecycle');
const { canonicalProtection } = require('../services/invitationEntitlements');

function validMetadata(validate) {
  return value => {
    try {
      validate(value);
      return true;
    } catch {
      return false;
    }
  };
}

const schema = new mongoose.Schema({
  lifecycle: {
    type: mongoose.Schema.Types.Mixed,
    default: undefined,
    validate: validMetadata(value => canonicalLifecycle(value, { workingCopy: true })),
  },
  entitlementProtection: {
    type: mongoose.Schema.Types.Mixed,
    default: undefined,
    validate: validMetadata(canonicalProtection),
  },
  _id: { type: String, required: true },
  owner: { type: mongoose.Schema.Types.ObjectId, required: true },
  scopeKey: { type: String, required: true },
  scopeKind: { type: String, enum: ['new', 'existing'], required: true },
  eventId: { type: mongoose.Schema.Types.ObjectId, required: true },
  schemaVersion: { type: Number, enum: [1], required: true },
  fields: { type: mongoose.Schema.Types.Mixed, required: true, validate: value => {
    try { validateManualFields(value); return true; } catch { return false; }
  } },
  manualBaseline: { type: mongoose.Schema.Types.Mixed, default: null },
  writeRevision: { type: mongoose.Schema.Types.BigInt, required: true,
    validate: value => typeof value === 'bigint' && value >= 0n && value <= 9223372036854775807n },
  createdAt: { type: Date, required: true },
  updatedAt: { type: Date, required: true },
  lastMeaningfulActivityAt: { type: Date, default: null },
  saveIntent: { type: mongoose.Schema.Types.Mixed, default: null },
  lastSave: { type: mongoose.Schema.Types.Mixed, default: undefined },
}, { collection: 'draft_recoveries', autoIndex: false, autoCreate: false, strict: 'throw', versionKey: false });

module.exports = mongoose.model('DraftRecovery', schema);
