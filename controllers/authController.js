const { OAuth2Client } = require("google-auth-library");
const User = require("../models/User");
const Customer = require("../models/Customer");
const Counter = require("../models/Counter");
const generateToken = require("../utils/generateToken");
const sendEmail = require("../utils/sendEmail");

const googleClient = new OAuth2Client(process.env.GOOGLE_CLIENT_ID);

const normalizeEmail = (v) => String(v || "").trim().toLowerCase();

/* Finds a user by email. Also tries the raw value so old accounts that were saved with
   capital letters can still log in. */
const findUserByEmail = (rawEmail) => {
  const raw = String(rawEmail || "").trim();
  const lower = raw.toLowerCase();
  return User.findOne({ email: { $in: lower === raw ? [lower] : [lower, raw] } });
};

/* Atomic customer ID: CUST-10001, CUST-10002 ...
   First time it runs it starts from the current number of customers, so the sequence
   continues exactly where the old countDocuments() logic was. */
const nextCustomerId = async () => {
  const inc = () =>
    Counter.findOneAndUpdate({ _id: "customer" }, { $inc: { seq: 1 } }, { new: true });

  let counter = await inc();
  if (!counter) {
    const count = await Customer.countDocuments();
    try {
      counter = await Counter.create({ _id: "customer", seq: count + 1 });
    } catch (err) {
      // another request created it at the same moment
      counter = await inc();
    }
  }
  return `CUST-${10000 + counter.seq}`;
};

// @desc Register a user (customer signup / all roles create)
exports.register = async (req, res) => {
  try {
    const { name, password, phone, address, pincode, role } = req.body;
    const email = normalizeEmail(req.body.email);

    if (!name || !email || !password) {
      return res.status(400).json({ message: "Please add all required fields" });
    }

    const cleanPincode = String(pincode || "").trim();
    const finalRole = role || "customer";

    // Pincode is required for customer sign-up
    if (finalRole === "customer") {
      if (!cleanPincode) {
        return res.status(400).json({ message: "Pincode is required" });
      }
      if (!/^\d{6}$/.test(cleanPincode)) {
        return res.status(400).json({ message: "Enter a valid 6-digit pincode" });
      }
    }

    const exists = await findUserByEmail(email).select("_id").lean();
    if (exists) {
      return res.status(400).json({ message: "User already exists" });
    }

    const user = await User.create({
      name,
      email,
      phone: phone || "",
      address: address || "",
      pincode: cleanPincode,
      password,
      role: finalRole,
    });

    // If customer, create a Customer profile doc
    if (user.role === "customer") {
      const customerId = await nextCustomerId();
      await Customer.create({
        user: user._id,
        customerId,
        name,
        phone: phone || "",
        address: address || "",
        pincode: cleanPincode,
        email,
        openingBalance: 0,
        totalMeals: 0,
        totalPaymentsReceived: 0,
        currentBalance: 0,
      });
    }

    // Welcome email (never blocks or breaks registration)
    sendEmail.trySend(user.email, sendEmail.welcomeEmail(user));

    res.status(201).json({
      _id: user._id,
      name: user.name,
      email: user.email,
      role: user.role,
      token: generateToken(user._id),
    });
  } catch (error) {
    if (error && error.code === 11000) {
      return res.status(400).json({ message: "User already exists" });
    }
    console.error(error);
    res.status(500).json({ message: error.message });
  }
};

// @desc Login user
exports.login = async (req, res) => {
  try {
    const { password } = req.body;

    const user = await findUserByEmail(req.body.email);
    if (!user) {
      return res.status(400).json({ message: "Invalid credentials" });
    }

    const isMatch = await user.matchPassword(password);
    if (!isMatch) {
      return res.status(400).json({ message: "Invalid credentials" });
    }

    // Sign-in email (never blocks or breaks login)
    sendEmail.trySend(user.email, sendEmail.loginEmail(user));

    res.json({
      _id: user._id,
      name: user.name,
      email: user.email,
      role: user.role,
      token: generateToken(user._id),
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: error.message });
  }
};

// @desc Login with Google (only for users who are already registered)
exports.googleLogin = async (req, res) => {
  try {
    const { credential } = req.body;
    if (!credential) {
      return res.status(400).json({ message: "Google credential missing" });
    }

    const ticket = await googleClient.verifyIdToken({
      idToken: credential,
      audience: process.env.GOOGLE_CLIENT_ID,
    });
    const payload = ticket.getPayload();

    if (!payload || !payload.email || !payload.email_verified) {
      return res.status(400).json({ message: "Google account email is not verified" });
    }

    const user = await findUserByEmail(payload.email);

    // Not registered -> do NOT create an account
    if (!user) {
      return res.status(404).json({
        code: "NOT_REGISTERED",
        message: "This Google account is not registered. Please create an account first.",
      });
    }

    // Sign-in email (never blocks or breaks login)
    sendEmail.trySend(user.email, sendEmail.loginEmail(user));

    res.json({
      _id: user._id,
      name: user.name,
      email: user.email,
      role: user.role,
      token: generateToken(user._id),
    });
  } catch (error) {
    console.error(error);
    res.status(401).json({ message: "Google sign-in failed. Please try again." });
  }
};

// @desc Get current user
exports.getMe = async (req, res) => {
  try {
    const user = await User.findById(req.user._id).select("-password").lean();
    res.json(user);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};
