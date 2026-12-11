const mongoose = require("mongoose");

/* Simple atomic counters (used for customerId so two signups never get the same ID) */
const counterSchema = new mongoose.Schema({
  _id: { type: String, required: true },
  seq: { type: Number, default: 0 },
});

module.exports = mongoose.models.Counter || mongoose.model("Counter", counterSchema);
