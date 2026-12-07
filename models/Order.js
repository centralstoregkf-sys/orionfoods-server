const mongoose = require("mongoose");

/* Snapshot of each extra item at the time of ordering (name + price are kept,
   so later price changes or deleting the item never change old orders). */
const extraSchema = new mongoose.Schema(
  {
    itemId: { type: mongoose.Schema.Types.ObjectId, ref: "ExtraItem" },
    name: { type: String, required: true },
    price: { type: Number, required: true },
    meal: { type: String, enum: ["breakfast", "lunch", "dinner"], required: true },
    qty: { type: Number, required: true, min: 1 },
  },
  { _id: false }
);

const orderSchema = new mongoose.Schema(
  {
    serviceId: { type: String, required: true, unique: true },
    customer: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Customer",
      required: true,
    },
    customerId: { type: String, required: true },
    email: { type: String, required: true },
    date: { type: String, required: true },
    breakfastCount: { type: Number, default: 0 },
    lunchCount: { type: Number, default: 0 },
    dinnerCount: { type: Number, default: 0 },
    /* totalCost already includes extrasCost */
    totalCost: { type: Number, required: true },

    extras: { type: [extraSchema], default: [] },
    extrasCost: { type: Number, default: 0 },

    locations: {
      type: mongoose.Schema.Types.Mixed,
      default: {},
    },
  },
  { timestamps: true }
);

module.exports = mongoose.model("Order", orderSchema);
