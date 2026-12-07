const mongoose = require("mongoose");

const MEALS = ["breakfast", "lunch", "dinner"];

const DEFAULTS = [
  { name: "Boiled egg", price: 15, meals: ["breakfast", "lunch", "dinner"] },
  { name: "Fish curry", price: 70, meals: ["lunch"] },
  { name: "Chicken curry", price: 100, meals: ["lunch"] },
];

const extraItemSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 60 },
    price: { type: Number, required: true, min: 0 },
    meals: { type: [String], default: ["lunch"] },
    active: { type: Boolean, default: true },
  },
  { timestamps: true }
);

let seeded = false;

/* Adds the 3 starter items once, only when the collection is empty. */
extraItemSchema.statics.ensureDefaults = async function ensureDefaults() {
  if (seeded) return;
  seeded = true;
  if ((await this.countDocuments()) === 0) await this.insertMany(DEFAULTS);
};

module.exports = mongoose.model("ExtraItem", extraItemSchema);
module.exports.MEALS = MEALS;
