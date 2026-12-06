const { fail } = require("./httpError");

const DELIVERY_PINCODES = [
  "682048",
  "682303",
  "682030",
  "682042",
  "682037",
  "683565",
];

/* Kitchen: Golden Cassia Business Hotel, Kakkanad */
const KITCHEN_LOCATION = { lat: 10.0166811, lng: 76.361225 };

/* Maximum delivery distance from the kitchen, in km */
const MAX_DELIVERY_KM = 3;

const isDeliverable = (pincode) =>
  DELIVERY_PINCODES.includes(String(pincode || "").trim());

const assertDeliverable = (customer) => {
  if (isDeliverable(customer.pincode)) return;
  if (customer.pincode) {
    fail(
      400,
      `Sorry, we deliver only to these pincodes: ${DELIVERY_PINCODES.join(", ")}. Your pincode ${customer.pincode} is not valid for delivery. Please change your pincode in your Profile.`
    );
  }
  fail(
    400,
    `We deliver only to these pincodes: ${DELIVERY_PINCODES.join(", ")}. Please add your pincode in your Profile.`
  );
};

const blank = (v) => v === undefined || v === null || String(v).trim() === "";

const sanitizeLocation = (body) => {
  const src = body || {};
  if (blank(src.lat) || blank(src.lng)) fail(400, "Enter a valid latitude and longitude");
  const lat = Number(src.lat);
  const lng = Number(src.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
    fail(400, "Enter a valid latitude and longitude");
  }
  const note = String(src.note || "").trim().slice(0, 200);

  const loc = { lat, lng, note, updatedAt: new Date() };
  if (!blank(src.accuracy)) {
    const accuracy = Number(src.accuracy);
    if (Number.isFinite(accuracy) && accuracy >= 0) loc.accuracy = Math.round(accuracy);
  }
  // optional address string coming from the frontend
  if (!blank(src.address)) {
    loc.address = String(src.address).trim().slice(0, 300);
  }
  return loc;
};

const distanceKm = (lat1, lng1, lat2, lng2) => {
  const rad = (d) => (d * Math.PI) / 180;
  const dLat = rad(lat2 - lat1);
  const dLng = rad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
};

const distanceFromKitchen = (lat, lng) =>
  distanceKm(lat, lng, KITCHEN_LOCATION.lat, KITCHEN_LOCATION.lng);

/* Finds the 6-digit pincode of a map point (OpenStreetMap Nominatim). Returns null if unknown. */
const resolvePincode = async (lat, lng) => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const url = `https://nominatim.openstreetmap.org/reverse?format=jsonv2&addressdetails=1&zoom=18&lat=${lat}&lon=${lng}`;
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        "User-Agent": "ORION-Foods/1.0 (meal ordering app; contact@orionfoods.local)",
        "Accept-Language": "en",
        Accept: "application/json",
      },
    });
    if (!res.ok) return null;
    const data = await res.json();

    // try several possible fields Nominatim may return
    const raw =
      (data?.address?.postcode) ||
      (data?.address?.postal_code) ||
      "";
    const digits = String(raw).replace(/\D/g, "");
    // Indian pincode is 6 digits; take the first 6 if longer
    if (digits.length >= 6) return digits.slice(0, 6);
    return null;
  } catch (error) {
    console.warn("resolvePincode failed:", error?.message || error);
    return null;
  } finally {
    clearTimeout(timer);
  }
};

/**
 * Throws if the spot is too far from the kitchen.
 * Tries to verify pincode via Nominatim, but if that fails we still allow
 * the location when it is within MAX_DELIVERY_KM (Nominatim is often unreliable on cloud hosts).
 * Returns the verified pincode or null.
 */
const assertLocationDeliverable = async (lat, lng) => {
  const km = distanceFromKitchen(lat, lng);
  if (km > MAX_DELIVERY_KM) {
    fail(
      400,
      `This location is ${km.toFixed(1)} km away from our kitchen. We deliver only within ${MAX_DELIVERY_KM} km, so it can't be used for delivery.`
    );
  }

  const pincode = await resolvePincode(lat, lng);

  if (pincode) {
    if (!isDeliverable(pincode)) {
      fail(
        400,
        `Sorry, we deliver only to these pincodes: ${DELIVERY_PINCODES.join(
          ", "
        )}. This location is in pincode ${pincode}, so it can't be used for delivery.`
      );
    }
    return pincode;
  }

  // Nominatim failed or returned no postcode.
  // Location is already within distance → allow it.
  // (Customer's own profile pincode is still checked by assertDeliverable elsewhere.)
  console.warn(
    `Could not resolve pincode for ${lat},${lng} – allowing because distance ${km.toFixed(
      2
    )} km ≤ ${MAX_DELIVERY_KM} km`
  );
  return null;
};

module.exports = {
  DELIVERY_PINCODES,
  KITCHEN_LOCATION,
  MAX_DELIVERY_KM,
  isDeliverable,
  assertDeliverable,
  sanitizeLocation,
  distanceKm,
  distanceFromKitchen,
  resolvePincode,
  assertLocationDeliverable,
  // old names kept for compatibility
  DELIVERY_PINCODE: "682048",
  HOTEL_LOCATION: KITCHEN_LOCATION,
  distanceFromHotel: distanceFromKitchen,
};
