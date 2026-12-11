const mongoose = require("mongoose");
const Order = require("../models/Order");
const Customer = require("../models/Customer");
const AutoPlan = require("../models/AutoPlan");
const ExtraItem = require("../models/ExtraItem");
const generateServiceId = require("../utils/serviceIdGenerator");
const { PRICE, normalCost } = require("../utils/pricing");
const { dateKey, assertOpen, todayIST } = require("../utils/cutoff");
const { assertDeliverable } = require("../utils/delivery");
const { fail, sendError } = require("../utils/httpError");
const { pushIfCrossedBelowMin } = require("../utils/pushNotifier");
const sendEmail = require("../utils/sendEmail"); // adjust the path if your email file is named differently

/* Email the customer when the balance reaches ₹500 or goes below it */
const LOW_BALANCE_EMAIL_AT = sendEmail.LOW_BALANCE_EMAIL_AT;

/* Day prices (must match the order form on the frontend). */
const FULL_DAY_COMBO = 200; // breakfast + lunch + dinner
const TWO_MEAL_COMBO = 145; // any two different meals

/* Every complete set of B + L + D costs FULL_DAY_COMBO.
   Of what is left, every pair of two different meals costs TWO_MEAL_COMBO
   (or their normal price if that is cheaper). The rest is charged at normal price.
   Auto orders pass their own totalCost. Extras are added on top of this. */
const dayCost = (bc, lc, dc) => {
  const sets = Math.min(bc, lc, dc);
  const rest = { breakfast: bc - sets, lunch: lc - sets, dinner: dc - sets };
  let total = sets * FULL_DAY_COMBO;

  const kinds = Object.keys(rest).filter((k) => rest[k] > 0);
  if (kinds.length === 2) {
    const [m1, m2] = kinds;
    const pairs = Math.min(rest[m1], rest[m2]);
    total += pairs * Math.min(TWO_MEAL_COMBO, PRICE[m1] + PRICE[m2]);
    rest[m1] -= pairs;
    rest[m2] -= pairs;
  }

  return total + normalCost(rest.breakfast, rest.lunch, rest.dinner);
};

const toCount = (v) => Math.max(0, Math.min(99, Math.floor(Number(v)) || 0));

/* Optional ?page=&limit= . Without them the newest `defaultLimit` records are returned
   (still an array, so the frontend keeps working). */
const paging = (query, defaultLimit) => {
  const limit = Math.min(1000, Math.max(1, Number(query.limit) || defaultLimit));
  const page = Math.max(1, Number(query.page) || 1);
  return { limit, skip: (page - 1) * limit };
};

/* ---------- extra items (boiled egg, fish curry, ...) ----------
   Request format: [{ itemId, meal, qty }]
   Prices always come from the database (or from the order's own saved snapshot),
   never from the client. */
const MEAL_KEYS = ["breakfast", "lunch", "dinner"];
const MAX_EXTRA_QTY = 20;

const sumExtras = (list) =>
  (list || []).reduce((t, e) => t + Number(e.price || 0) * Number(e.qty || 0), 0);

const plainExtras = (list) =>
  (list || []).map((e) => ({
    itemId: e.itemId,
    name: e.name,
    price: e.price,
    meal: e.meal,
    qty: e.qty,
  }));

/* existing: the order's current extras. An item that is already on the order keeps its
   saved name and price, even if the item was later hidden, deleted or re-priced. */
const cleanExtras = async (raw, { bc, lc, dc }, existing = []) => {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const counts = { breakfast: bc, lunch: lc, dinner: dc };
  const old = new Map((existing || []).map((e) => [`${e.meal}:${e.itemId}`, e]));

  const wanted = new Map();
  for (const r of raw) {
    const meal = r && r.meal;
    const id = String((r && r.itemId) || "");
    const qty = Math.max(0, Math.min(MAX_EXTRA_QTY, Math.floor(Number(r && r.qty)) || 0));
    if (!MEAL_KEYS.includes(meal) || !mongoose.isValidObjectId(id) || qty === 0) continue;
    if (!(counts[meal] > 0)) continue; // extras only for meals that are really ordered
    const key = `${meal}:${id}`;
    const have = wanted.get(key) ? wanted.get(key).qty : 0;
    wanted.set(key, { meal, id, qty: Math.min(MAX_EXTRA_QTY, have + qty) });
  }
  if (wanted.size === 0) return [];

  const ids = [...new Set([...wanted.values()].map((w) => w.id))];
  const items = await ExtraItem.find({ _id: { $in: ids } }).lean();
  const byId = new Map(items.map((i) => [String(i._id), i]));

  const out = [];
  for (const [key, w] of wanted) {
    const prev = old.get(key);
    if (prev) {
      out.push({ itemId: prev.itemId, name: prev.name, price: prev.price, meal: w.meal, qty: w.qty });
      continue;
    }
    const item = byId.get(w.id);
    if (!item || !item.active || !(item.meals || []).includes(w.meal)) {
      fail(400, `${item ? item.name : "This extra item"} is not available for ${w.meal}`);
    }
    out.push({ itemId: item._id, name: item.name, price: item.price, meal: w.meal, qty: w.qty });
  }
  return out;
};

/* a short signature of the extras of one meal, used to see if they changed */
const extrasSig = (list, meal) =>
  (list || [])
    .filter((e) => e.meal === meal)
    .map((e) => `${e.itemId}x${e.qty}`)
    .sort()
    .join("|");

/* ---------- per-meal delivery locations ----------
   { breakfast: {lat,lng,address?,note?,accuracy?} | null, lunch: ..., dinner: ... }
   Only meals that are really ordered keep a location, everything else becomes null.
   Only known, cleaned fields are stored. */
const validLoc = (l) =>
  l &&
  Number.isFinite(Number(l.lat)) &&
  Number.isFinite(Number(l.lng)) &&
  Math.abs(Number(l.lat)) <= 90 &&
  Math.abs(Number(l.lng)) <= 180;

const clip = (v, max) => (typeof v === "string" ? v.trim().slice(0, max) : "");

const cleanLoc = (l) => {
  if (!validLoc(l)) return null;
  const out = { lat: Number(l.lat), lng: Number(l.lng) };
  const address = clip(l.address, 300);
  const note = clip(l.note, 200);
  const accuracy = Number(l.accuracy);
  if (address) out.address = address;
  if (note) out.note = note;
  if (Number.isFinite(accuracy) && accuracy > 0) out.accuracy = Math.round(accuracy);
  return out;
};

const cleanLocations = (raw, { bc, lc, dc }) => {
  const src = raw && typeof raw === "object" ? raw : {};
  return {
    breakfast: bc > 0 ? cleanLoc(src.breakfast) : null,
    lunch: lc > 0 ? cleanLoc(src.lunch) : null,
    dinner: dc > 0 ? cleanLoc(src.dinner) : null,
  };
};

/* ---------- balance changes (atomic) ----------
   One database operation checks the balance AND changes it, so two orders placed at the
   same moment can never both pass the check. The in-memory `customer` is kept in sync
   so the code that uses it afterwards (push / email) sees the new values.
   delta > 0 charges the customer, delta < 0 refunds. Returns the balance before the change. */
const NOT_ENOUGH_BALANCE =
  "Not enough balance. Your balance must stay above ₹0. Please add a payment first.";

const chargeCustomer = async (customer, delta, mealsDelta) => {
  const filter = { _id: customer._id };
  if (delta > 0) filter.currentBalance = { $gt: delta }; // balance must stay above ₹0

  const updated = await Customer.findOneAndUpdate(
    filter,
    { $inc: { currentBalance: -delta, totalMeals: mealsDelta } },
    { new: true }
  );
  if (!updated) {
    if (delta > 0) fail(400, NOT_ENOUGH_BALANCE);
    fail(404, "Customer profile not found");
  }

  customer.currentBalance = updated.currentBalance;
  customer.totalMeals = updated.totalMeals;
  return Number(updated.currentBalance) + delta;
};

/* undo of chargeCustomer when the order could not be saved */
const refundCustomer = async (customer, delta, mealsDelta) => {
  try {
    const updated = await Customer.findOneAndUpdate(
      { _id: customer._id },
      { $inc: { currentBalance: delta, totalMeals: -mealsDelta } },
      { new: true }
    );
    if (updated) {
      customer.currentBalance = updated.currentBalance;
      customer.totalMeals = updated.totalMeals;
    }
  } catch (err) {
    console.error("Balance rollback failed:", customer._id, delta, err.message);
  }
};

/* Sends one email when this change moved the balance from above ₹500 to ₹500 or below.
   Never blocks or breaks the order if the email fails.
   After it is sent, today is marked so the daily reminder doesn't repeat it the same day. */
const emailIfCrossedMinimum = (customer, balanceBefore) => {
  const after = Number(customer.currentBalance);
  const before = Number(balanceBefore);
  if (!customer.email) return;
  if (!(before > LOW_BALANCE_EMAIL_AT && after <= LOW_BALANCE_EMAIL_AT)) return;

  sendEmail
    .trySend(customer.email, sendEmail.lowBalanceEmail(customer, after))
    .then((sent) => {
      if (!sent) return;
      return Customer.collection.updateOne(
        { _id: customer._id },
        { $set: { lowBalanceEmailDate: todayIST() } }
      );
    })
    .catch((err) => console.error("Low balance email mark failed:", err.message));
};

/* One order per customer per date. Pass exceptId when moving an existing order.
   Only orders close to that date are loaded (not the whole history), then the exact
   date key is compared. */
const assertNoOrderOnDate = async (customer, date, exceptId) => {
  const key = dateKey(date);
  const t = new Date(date).getTime();

  const filter = { customer: customer._id };
  if (Number.isFinite(t)) {
    const WINDOW = 36 * 60 * 60 * 1000; // covers any timezone / IST offset
    filter.date = { $gte: new Date(t - WINDOW), $lte: new Date(t + WINDOW) };
  }

  const near = await Order.find(filter).select("date").lean();
  const clash = near.some(
    (o) => String(o._id) !== String(exceptId || "") && dateKey(o.date) === key
  );
  if (clash) {
    fail(
      400,
      `An order already exists on ${key}. Only one order per date is allowed, so please edit the existing order instead.`
    );
  }
};

/* notify: true -> also email the customer an order confirmation (used for normal orders only;
   auto-order days are covered by one single auto-order email).
   extras: cleaned extras (see cleanExtras). Their cost is added on top of the meal cost. */
const placeOrder = async (
  customer,
  { date, bc, lc, dc, totalCost, locations, extras },
  { notify = false } = {}
) => {
  const list = extras || [];
  const extrasCost = sumExtras(list);
  const base = totalCost === undefined ? dayCost(bc, lc, dc) : totalCost;
  const cost = base + extrasCost;
  const meals = bc + lc + dc;

  await assertNoOrderOnDate(customer, date);
  const serviceId = await generateServiceId();

  // check + take the money in one atomic step
  const balanceBefore = await chargeCustomer(customer, cost, meals);

  let order;
  try {
    order = await Order.create({
      serviceId,
      customer: customer._id,
      customerId: customer.customerId,
      email: customer.email,
      date,
      breakfastCount: bc,
      lunchCount: lc,
      dinnerCount: dc,
      totalCost: cost,
      extras: list,
      extrasCost,
      ...(locations ? { locations } : {}),
    });
  } catch (err) {
    await refundCustomer(customer, cost, meals); // order not saved -> give the money back
    throw err;
  }

  // Order confirmation email (normal orders)
  if (notify && customer.email) {
    sendEmail.trySend(customer.email, sendEmail.orderEmail(customer, order, dateKey(order.date)));
  }

  // Phone push if this order pushed the balance below the minimum
  pushIfCrossedBelowMin(customer, balanceBefore);
  // Email if the balance reached ₹500 or below
  emailIfCrossedMinimum(customer, balanceBefore);

  return order;
};

/* locations: pass cleaned locations to replace them, or leave undefined to keep the
   saved ones. Either way, a meal that is no longer ordered loses its location.
   extras: pass cleaned extras to replace them, or leave undefined to keep the saved ones.
   Extras of a meal that is no longer ordered are dropped. */
const reviseOrder = async (customer, order, { date, bc, lc, dc, totalCost, locations, extras }) => {
  const meals = { breakfast: bc, lunch: lc, dinner: dc };
  const nextExtras = (extras !== undefined ? extras : plainExtras(order.extras)).filter(
    (e) => meals[e.meal] > 0
  );
  const extrasCost = sumExtras(nextExtras);

  const base = totalCost === undefined ? dayCost(bc, lc, dc) : totalCost;
  const cost = base + extrasCost;
  const oldMeals = order.breakfastCount + order.lunchCount + order.dinnerCount;
  const newMeals = bc + lc + dc;
  const delta = cost - order.totalCost;
  const mealsDelta = newMeals - oldMeals;

  if (date && dateKey(date) !== dateKey(order.date)) {
    await assertNoOrderOnDate(customer, date, order._id);
  }

  // check + change the balance in one atomic step
  const balanceBefore = await chargeCustomer(customer, delta, mealsDelta);

  try {
    if (date) order.date = date;
    order.breakfastCount = bc;
    order.lunchCount = lc;
    order.dinnerCount = dc;
    order.totalCost = cost;
    order.extras = nextExtras;
    order.extrasCost = extrasCost;
    order.locations = cleanLocations(locations || order.locations, { bc, lc, dc });
    order.markModified("locations");
    await order.save();
  } catch (err) {
    await refundCustomer(customer, delta, mealsDelta); // order not saved -> undo the balance change
    throw err;
  }

  // Phone push if this change pushed the balance below the minimum
  pushIfCrossedBelowMin(customer, balanceBefore);
  // Email if the balance reached ₹500 or below
  emailIfCrossedMinimum(customer, balanceBefore);

  return order;
};

/* refunds the full totalCost, which already includes the extras.
   The order is deleted first; if it was already gone (double click) nothing is refunded twice. */
const removeOrder = async (customer, order) => {
  const deleted = await Order.findByIdAndDelete(order._id);
  if (!deleted) return;

  const meals = order.breakfastCount + order.lunchCount + order.dinnerCount;
  const updated = await Customer.findOneAndUpdate(
    { _id: customer._id },
    { $inc: { currentBalance: order.totalCost, totalMeals: -meals } },
    { new: true }
  );
  if (updated) {
    customer.currentBalance = updated.currentBalance;
    customer.totalMeals = updated.totalMeals;
  }
};

exports.PRICE = PRICE;
exports.FULL_DAY_COMBO = FULL_DAY_COMBO;
exports.TWO_MEAL_COMBO = TWO_MEAL_COMBO;
exports.dayCost = dayCost;
exports.placeOrder = placeOrder;
exports.reviseOrder = reviseOrder;
exports.removeOrder = removeOrder;

exports.createOrder = async (req, res) => {
  try {
    const { date, breakfastCount, lunchCount, dinnerCount, customer: customerRef } = req.body;

    const isPrivileged = ["admin", "staff"].includes(req.user.role);
    const customer =
      isPrivileged && customerRef
        ? await Customer.findById(customerRef)
        : await Customer.findOne({ user: req.user._id });

    if (!customer) fail(404, "Customer profile not found");
    if (!isPrivileged) assertDeliverable(customer);
    if (!date) fail(400, "Please select a date");

    const bc = toCount(breakfastCount);
    const lc = toCount(lunchCount);
    const dc = toCount(dinnerCount);
    if (bc + lc + dc === 0) fail(400, "Add at least one meal");

    if (!isPrivileged) {
      assertOpen(dateKey(date), { breakfast: bc > 0, lunch: lc > 0, dinner: dc > 0 });
    }

    /* the order form sends a location per meal; if none is sent (e.g. admin adds an
       order), the customer's saved profile location is used for every meal */
    const profileLoc = customer.location;
    const rawLocations =
      req.body.locations && typeof req.body.locations === "object"
        ? req.body.locations
        : { breakfast: profileLoc, lunch: profileLoc, dinner: profileLoc };
    const locations = cleanLocations(rawLocations, { bc, lc, dc });

    const extras = await cleanExtras(req.body.extras, { bc, lc, dc });

    const order = await placeOrder(
      customer,
      { date, bc, lc, dc, locations, extras },
      { notify: true }
    );
    res.status(201).json(order);
  } catch (error) {
    sendError(res, error);
  }
};

exports.getMyOrders = async (req, res) => {
  try {
    const customer = await Customer.findOne({ user: req.user._id }).select("_id").lean();
    if (!customer) return res.status(404).json({ message: "Not found" });

    const { limit, skip } = paging(req.query, 200);
    const orders = await Order.find({ customer: customer._id })
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean();
    res.json(orders);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

exports.getAllOrders = async (req, res) => {
  try {
    const { limit, skip } = paging(req.query, 500);
    const orders = await Order.find()
      .populate("customer", "name customerId phone email address pincode location")
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean();
    res.json(orders);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

exports.updateMyOrder = async (req, res) => {
  try {
    const customer = await Customer.findOne({ user: req.user._id });
    if (!customer) fail(404, "Customer profile not found");

    const order = await Order.findOne({ _id: req.params.id, customer: customer._id });
    if (!order) fail(404, "Order not found");

    const inPlan = await AutoPlan.exists({ customer: customer._id, "days.order": order._id });
    if (inPlan) fail(400, "This order is part of your auto order. Edit it from Set auto order.");

    const date = dateKey(order.date);
    const next = {
      breakfast: toCount(req.body.breakfastCount),
      lunch: toCount(req.body.lunchCount),
      dinner: toCount(req.body.dinnerCount),
    };

    /* extras sent -> replace them; not sent -> keep the saved ones */
    const nextExtras = Array.isArray(req.body.extras)
      ? await cleanExtras(
          req.body.extras,
          { bc: next.breakfast, lc: next.lunch, dc: next.dinner },
          order.extras
        )
      : undefined;
    const extrasChanged = (meal) =>
      nextExtras !== undefined && extrasSig(order.extras, meal) !== extrasSig(nextExtras, meal);

    assertOpen(date, {
      breakfast: next.breakfast !== order.breakfastCount || extrasChanged("breakfast"),
      lunch: next.lunch !== order.lunchCount || extrasChanged("lunch"),
      dinner: next.dinner !== order.dinnerCount || extrasChanged("dinner"),
    });

    if (next.breakfast + next.lunch + next.dinner === 0) {
      await removeOrder(customer, order);
      return res.json({ deleted: true });
    }

    /* locations sent -> replace them; not sent -> keep the saved ones */
    const locations =
      req.body.locations && typeof req.body.locations === "object"
        ? cleanLocations(req.body.locations, {
            bc: next.breakfast,
            lc: next.lunch,
            dc: next.dinner,
          })
        : undefined;

    await reviseOrder(customer, order, {
      bc: next.breakfast,
      lc: next.lunch,
      dc: next.dinner,
      locations,
      extras: nextExtras,
    });
    res.json(order);
  } catch (error) {
    sendError(res, error);
  }
};

exports.updateOrder = async (req, res) => {
  try {
    const order = await Order.findById(req.params.id);
    if (!order) fail(404, "Not found");

    const customer = await Customer.findById(order.customer);
    if (!customer) fail(404, "Customer missing");

    const { date, breakfastCount, lunchCount, dinnerCount } = req.body;
    const bc = toCount(breakfastCount);
    const lc = toCount(lunchCount);
    const dc = toCount(dinnerCount);

    /* extras not sent (admin edit form) -> the order keeps its saved extras */
    const extras = Array.isArray(req.body.extras)
      ? await cleanExtras(req.body.extras, { bc, lc, dc }, order.extras)
      : undefined;

    await reviseOrder(customer, order, {
      date: date || undefined,
      bc,
      lc,
      dc,
      extras,
    });

    res.json(order);
  } catch (error) {
    sendError(res, error);
  }
};

exports.deleteOrder = async (req, res) => {
  try {
    const order = await Order.findById(req.params.id);
    if (!order) return res.status(404).json({ message: "Not found" });

    const customer = await Customer.findById(order.customer);
    if (customer) {
      await removeOrder(customer, order);
    } else {
      await Order.findByIdAndDelete(req.params.id);
    }

    res.json({ message: "Order deleted" });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};
