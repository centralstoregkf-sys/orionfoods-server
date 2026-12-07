const express = require("express");
const ExtraItem = require("../models/ExtraItem");
const { protect } = require("../middleware/authMiddleware");
const { fail, sendError } = require("../utils/httpError");

const router = express.Router();
const MEALS = ["breakfast", "lunch", "dinner"];

/* admin check done here, so no other middleware name is needed */
const adminOnly = (req, res, next) => {
  if (req.user && req.user.role === "admin") return next();
  return res.status(403).json({ message: "Admin access only" });
};

const clean = (b = {}) => {
  const name = String(b.name || "").trim().slice(0, 60);
  const price = Number(b.price);
  const meals = [...new Set((Array.isArray(b.meals) ? b.meals : []).filter((m) => MEALS.includes(m)))];
  if (!name) fail(400, "Item name is required");
  if (!Number.isFinite(price) || price < 0) fail(400, "Enter a valid price");
  if (meals.length === 0) fail(400, "Choose at least one meal");
  return { name, price: Math.round(price), meals, active: b.active !== false };
};

/* Everyone logged in can read. Customers/staff only get active items,
   admin gets all with ?all=1 */
router.get("/", protect, async (req, res) => {
  try {
    await ExtraItem.ensureDefaults();
    const showAll = req.user.role === "admin" && req.query.all === "1";
    const items = await ExtraItem.find(showAll ? {} : { active: true }).sort({ createdAt: 1 });
    res.json(items);
  } catch (error) {
    sendError(res, error);
  }
});

router.post("/", protect, adminOnly, async (req, res) => {
  try {
    const item = await ExtraItem.create(clean(req.body));
    res.status(201).json(item);
  } catch (error) {
    sendError(res, error);
  }
});

router.put("/:id", protect, adminOnly, async (req, res) => {
  try {
    const item = await ExtraItem.findByIdAndUpdate(req.params.id, clean(req.body), {
      new: true,
      runValidators: true,
    });
    if (!item) fail(404, "Extra item not found");
    res.json(item);
  } catch (error) {
    sendError(res, error);
  }
});

router.delete("/:id", protect, adminOnly, async (req, res) => {
  try {
    const item = await ExtraItem.findByIdAndDelete(req.params.id);
    if (!item) fail(404, "Extra item not found");
    res.json({ message: "Extra item deleted" });
  } catch (error) {
    sendError(res, error);
  }
});

module.exports = router;
