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

/* Maximum delivery distance from the kitchen, in km (was 1 → now 3) */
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

const resolvePincode = async (lat, lng) => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const url = `https://nominatim.openstreetmap.org/reverse?format=jsonv2&addressdetails=1&zoom=18&lat=${lat}&lon=${lng}`;
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        "User-Agent": "ORION-Foods/1.0 (meal ordering app)",
        "Accept-Language": "en",
      },
    });
    if (!res.ok) return null;
    const data = await res.json();
    const match = String((data && data.address && data.address.postcode) || "").match(/(\d{3})\s?(\d{3})/);
    return match ? `${match[1]}${match[2]}` : null;
  } catch (error) {
    return null;
  } finally {
    clearTimeout(timer);
  }
};

const assertLocationDeliverable = async (lat, lng) => {
  const km = distanceFromKitchen(lat, lng);
  if (km > MAX_DELIVERY_KM) {
    fail(
      400,
      `This location is ${km.toFixed(1)} km away from our kitchen. We deliver only within ${MAX_DELIVERY_KM} km, so it can't be used for delivery.`
    );
  }

  const pincode = await resolvePincode(lat, lng);
  if (!pincode) {
    fail(502, "Couldn't verify the pincode of this spot. Please move the pin a little and try again.");
  }
  if (!isDeliverable(pincode)) {
    fail(
      400,
      `Sorry, we deliver only to these pincodes: ${DELIVERY_PINCODES.join(", ")}. This location is in pincode ${pincode}, so it can't be used for delivery.`
    );
  }
  return pincode;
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
