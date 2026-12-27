import jwt from "jsonwebtoken";
import { isStaging, stagingOrigin, productionCards } from "#utils/staging";

const PURPOSE = "save-card";
const acceptancePurpose = isStaging ? "sandbox-save-card" : "production-save-card";
const lifetime = 7 * 24 * 60 * 60;

// Derived secret so a card link can never be used as a login token (and vice versa)
function secret() {
  if (!process.env.JWT_SECRET?.trim()) throw new Error("Card link signing is not configured.");
  return `${process.env.JWT_SECRET}:${isStaging ? "staging:" : ""}${PURPOSE}`;
}

export function quoteExpired(ride) {
  return !ride.quoted_at || !(new Date(ride.quoted_at).getTime() + lifetime * 1000 > Date.now());
}

export function acceptsCard(ride) {
  return (isStaging || productionCards) && ride?.status === "price_pending" && ride.paid_status === "unpaid" &&
    !ride.square_card_id && !ride.square_customer_id && ride.quote_version > 0 &&
    Number(ride.total_cost) > 0 && !quoteExpired(ride);
}

export function customerLink(ride) {
  if (!acceptsCard(ride)) throw new Error("Quote unavailable");
  const token = jwt.sign({
    purpose: acceptancePurpose, rideId: ride.id, amount: Number(ride.total_cost).toFixed(2),
    version: ride.quote_version, iat: Math.floor(new Date(ride.quoted_at).getTime() / 1000),
  }, `${secret()}:${acceptancePurpose}`, { expiresIn: lifetime });
  return `${isStaging ? stagingOrigin : process.env.FRONTEND_URL}/save-card#customer=${token}`;
}

export function verifyCustomerLink(token) {
  if ((!isStaging && !productionCards) || typeof token !== "string") return null;
  try {
    const link = jwt.verify(token, `${secret()}:${acceptancePurpose}`, { algorithms: ["HS256"] });
    if (link.purpose !== acceptancePurpose || !Number.isSafeInteger(link.rideId) ||
        !Number.isSafeInteger(link.version) || link.version < 1 ||
        !Number.isSafeInteger(link.iat) || link.exp !== link.iat + lifetime ||
        !/^\d{1,8}\.\d{2}$/.test(link.amount)) return null;
    return link;
  } catch {
    return null;
  }
}

/** Signed, expiring token embedded in the "Save your card" link. Bound to one ride and quote amount. */
export function createCardLinkToken(ride, totalCost) {
  return jwt.sign(
    {
      purpose: PURPOSE, rideId: ride.id, amount: Number(totalCost).toFixed(2),
      version: ride.quote_version ?? 0,
      iat: Math.floor((ride.quoted_at ? new Date(ride.quoted_at).getTime() : Date.now()) / 1000),
    },
    secret(),
    { expiresIn: lifetime },
  );
}

/** Returns { rideId, amount } or throws if invalid/expired */
export function verifyCardLinkToken(token) {
  const payload = jwt.verify(token, secret());
  if (payload.purpose !== PURPOSE) throw new Error("Invalid token purpose");
  return { rideId: payload.rideId, amount: payload.amount, version: payload.version ?? 0 };
}

export function matchesQuote(link, ride) {
  return ride && ride.id === link.rideId && ride.quote_version === link.version &&
    ride.total_cost != null && Number(ride.total_cost).toFixed(2) === link.amount;
}

export function buildCardLinkUrl(token) {
  // A fragment never reaches Vercel's request URL or access logs.
  if (!isStaging) throw new Error("Administrator preview is staging only.");
  return `${stagingOrigin}/save-card#${token}`;
}
