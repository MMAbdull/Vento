const mongoose = require("mongoose");

const { contentDefinition } = require('../utils/eventContent');

const eventSchema = new mongoose.Schema(
  {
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
