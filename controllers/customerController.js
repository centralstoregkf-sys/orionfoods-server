const Customer = require("../models/Customer");
const User = require("../models/User");
const { fail, sendError } = require("../utils/httpError");
const { sanitizeLocation, assertLocationDeliverable } = require("../utils/delivery");

/* Optional ?page=&limit= . Without them the newest 500 records are returned (still an array,
   so the frontend keeps working). */
const paging = (query, defaultLimit = 500) => {
  const limit = Math.min(1000, Math.max(1, Number(query.limit) || defaultLimit));
  const page = Math.max(1, Number(query.page) || 1);
  return { limit, skip: (page - 1) * limit };
};

/* Validates the pin's pincode, saves the location and syncs the pincode to Customer + User */
const saveLocation = async (customer, body) => {
  const loc = sanitizeLocation(body);
  const pincode = await assertLocationDeliverable(loc.lat, loc.lng);

  customer.location = loc;
  customer.pincode = pincode;
  await customer.save();

  if (customer.user) {
    await User.findByIdAndUpdate(customer.user, { pincode });
  }
  return customer;
};

exports.getMyProfile = async (req, res) => {
  try {
    const customer = await Customer.findOne({ user: req.user._id }).lean();
    if (!customer) {
      return res.status(404).json({ message: "Customer profile not found" });
    }
    res.json(customer);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

exports.updateMyProfile = async (req, res) => {
  try {
    const customer = await Customer.findOne({ user: req.user._id });
    if (!customer) {
      return res.status(404).json({ message: "Customer profile not found" });
    }

    const name = String(req.body.name || "").trim();
    const phone = String(req.body.phone || "").trim();
    const email = String(req.body.email || "").trim().toLowerCase();
    const address = String(req.body.address || "").trim();
    const pincode = String(req.body.pincode || "").trim();

    if (!name || !phone || !email || !address || !pincode) {
      return res
        .status(400)
        .json({ message: "Name, phone, email, address and pincode are required" });
    }
    if (!/^[0-9+\-\s]{7,15}$/.test(phone)) {
      return res.status(400).json({ message: "Enter a valid phone number" });
    }
    if (!/^\S+@\S+\.\S+$/.test(email)) {
      return res.status(400).json({ message: "Enter a valid email address" });
    }
    if (!/^\d{6}$/.test(pincode)) {
      return res.status(400).json({ message: "Enter a valid 6-digit pincode" });
    }

    if (email !== String(customer.email || "").toLowerCase()) {
      const taken = await User.findOne({ email, _id: { $ne: req.user._id } })
        .select("_id")
        .lean();
      if (taken) return res.status(400).json({ message: "This email is already in use" });
    }

    customer.name = name;
    customer.phone = phone;
    customer.email = email;
    customer.address = address;
    customer.pincode = pincode;

    // the two writes do not depend on each other, so run them together
    await Promise.all([
      customer.save(),
      User.findByIdAndUpdate(req.user._id, { name, email, phone, address, pincode }),
    ]);

    res.json(customer);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

exports.updateMyLocation = async (req, res) => {
  try {
    const customer = await Customer.findOne({ user: req.user._id });
    if (!customer) fail(404, "Customer profile not found");

    await saveLocation(customer, req.body);
    res.json(customer);
  } catch (error) {
    sendError(res, error);
  }
};

exports.updateCustomerLocation = async (req, res) => {
  try {
    const customer = await Customer.findById(req.params.id);
    if (!customer) fail(404, "Not found");

    await saveLocation(customer, req.body);
    res.json(customer);
  } catch (error) {
    sendError(res, error);
  }
};

exports.getAllCustomers = async (req, res) => {
  try {
    const { limit, skip } = paging(req.query);
    const customers = await Customer.find()
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean();
    res.json(customers);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

exports.getCustomerById = async (req, res) => {
  try {
    const customer = await Customer.findById(req.params.id).lean();
    if (!customer) return res.status(404).json({ message: "Not found" });
    res.json(customer);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

/* Only these fields can be edited here. Balance fields (currentBalance, openingBalance,
   totalMeals, totalPaymentsReceived) change only through orders and payments.
   Add more names to this list if your admin edit form needs them. */
const EDITABLE_FIELDS = ["name", "phone", "email", "address", "pincode"];

exports.updateCustomer = async (req, res) => {
  try {
    const update = {};
    for (const key of EDITABLE_FIELDS) {
      if (req.body[key] !== undefined) update[key] = String(req.body[key]).trim();
    }
    if (update.email) update.email = update.email.toLowerCase();
    if (update.pincode !== undefined && !/^\d{6}$/.test(update.pincode)) {
      return res.status(400).json({ message: "Enter a valid 6-digit pincode" });
    }

    const customer = await Customer.findByIdAndUpdate(req.params.id, update, { new: true });
    if (!customer) return res.status(404).json({ message: "Not found" });
    res.json(customer);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

exports.deleteCustomer = async (req, res) => {
  try {
    const customer = await Customer.findById(req.params.id).select("user").lean();
    if (!customer) return res.status(404).json({ message: "Not found" });
    await Promise.all([
      User.findByIdAndDelete(customer.user),
      Customer.findByIdAndDelete(req.params.id),
    ]);
    res.json({ message: "Customer deleted" });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};
