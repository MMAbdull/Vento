const mongoose = require("mongoose");

const { contentDefinition } = require('../utils/eventContent');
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

const eventSchema = new mongoose.Schema(
  {
    lifecycle: {
      type: mongoose.Schema.Types.Mixed,
      default: undefined,
      validate: validMetadata(canonicalLifecycle),
    },
    entitlementProtection: {
      type: mongoose.Schema.Types.Mixed,
      default: undefined,
      validate: validMetadata(canonicalProtection),
    },
    writeRevision: {
      type: mongoose.Schema.Types.BigInt,
      default: 0n,
      validate: value => typeof value === 'bigint' && value >= 0n && value <= 9223372036854775807n,
    },
    owner: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },


    ...contentDefinition,
    contentModelVersion: { type: Number, enum: [2] },
    draftSavedAt: { type: Date },
    publishedSnapshot: {
      type: new mongoose.Schema({
        fields: { type: new mongoose.Schema(contentDefinition, { _id: false }), required: true },
        publishedAt: { type: Date, default: null },
        sourceWriteRevision: { type: String, default: null },
      }, { _id: false }),
      default: undefined,
    },

    slug: {
      type: String,
      unique: true,
      sparse: true,
    },

    status: {
      type: String,
      enum: ["draft", "published", "unpublished", "deleted"],
      default: "draft",
    },
  },
  {
    timestamps: true,
  }
);

module.exports = mongoose.model("Event", eventSchema);
