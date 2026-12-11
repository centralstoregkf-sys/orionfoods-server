const Payment = require("../models/Payment");
const Customer = require("../models/Customer");
const cloudinary = require("../config/cloudinary");
const fs = require("fs");
const { notifyAfterPayment } = require("../utils/balanceNotifier");
const { pushIfBelowMin } = require("../utils/pushNotifier");

const removeTempFile = (file) => {
  if (file?.path) fs.unlink(file.path, () => {});
};

/* Optional ?page=&limit= . Without them the newest `defaultLimit` records are returned
   (still an array, so the frontend keeps working). */
const paging = (query, defaultLimit) => {
  const limit = Math.min(1000, Math.max(1, Number(query.limit) || defaultLimit));
  const page = Math.max(1, Number(query.page) || 1);
  return { limit, skip: (page - 1) * limit };
};

// @desc Create a payment
//  - customer: screenshot required, saved as "processing"
//  - admin: any customer (via `customer` id), screenshot optional, saved as "confirmed"
exports.createPayment = async (req, res) => {
  try {
    const { amount, customer: customerRef } = req.body;
    const isAdmin = req.user.role === "admin";
    const amt = Number(amount);

    if (!(amt > 0)) {
      removeTempFile(req.file);
      return res.status(400).json({ message: "Enter a valid amount" });
    }

    if (!isAdmin && !req.file) {
      return res.status(400).json({ message: "Screenshot required" });
    }

    const customer =
      isAdmin && customerRef
        ? await Customer.findById(customerRef).select("_id customerId").lean()
        : await Customer.findOne({ user: req.user._id }).select("_id customerId").lean();

    if (!customer) {
      removeTempFile(req.file);
      return res.status(404).json({ message: "Customer not found" });
    }

    // upload to cloudinary from disk (only if a file was sent)
    let screenshot = "";
    if (req.file) {
      try {
        const result = await cloudinary.uploader.upload(req.file.path, {
          folder: "food-ordering-payments",
        });
        screenshot = result.secure_url;
      } finally {
        removeTempFile(req.file); // async, also runs if the upload fails
      }
    }

    const payment = await Payment.create({
      customer: customer._id,
      customerId: customer.customerId,
      amount: amt,
      screenshot,
      status: isAdmin ? "confirmed" : "processing",
    });

    // Balances update immediately, as per requirement (atomic, no full document save)
    const updated = await Customer.findOneAndUpdate(
      { _id: customer._id },
      {
        $inc: {
          openingBalance: amt,
          currentBalance: amt,
          ...(isAdmin ? { totalPaymentsReceived: amt } : {}), // already confirmed
        },
      },
      { new: true }
    );

    // Email if balance is still below the minimum after this payment
    if (updated) notifyAfterPayment(updated);

    // Phone push if balance is still below the minimum after this payment
    if (updated) pushIfBelowMin(updated);

    res.status(201).json(payment);
  } catch (error) {
    removeTempFile(req.file);
    console.error(error);
    res.status(500).json({ message: error.message });
  }
};

// @desc Get my payments (customer)
exports.getMyPayments = async (req, res) => {
  try {
    const customer = await Customer.findOne({ user: req.user._id }).select("_id").lean();
    if (!customer) return res.status(404).json({ message: "Not found" });

    const { limit, skip } = paging(req.query, 200);
    const payments = await Payment.find({ customer: customer._id })
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean();
    res.json(payments);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc Get all payments (admin)
exports.getAllPayments = async (req, res) => {
  try {
    const { limit, skip } = paging(req.query, 300);
    const payments = await Payment.find()
      .populate("customer", "name customerId phone email")
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean();
    res.json(payments);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc Confirm / reject payment (admin)
exports.updatePaymentStatus = async (req, res) => {
  try {
    const { status } = req.body;
    const payment = await Payment.findById(req.params.id);
    if (!payment) return res.status(404).json({ message: "Not found" });

    if (status === "confirmed" && payment.status !== "confirmed") {
      await Customer.updateOne(
        { _id: payment.customer },
        { $inc: { totalPaymentsReceived: payment.amount } }
      );
    }

    payment.status = status;
    await payment.save();
    res.json(payment);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};
