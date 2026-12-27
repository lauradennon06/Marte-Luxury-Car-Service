import { Router } from "express";
import { checkRateLimit } from "@vercel/firewall";
import { getRideById } from "#db/queries/rides";
import { acceptanceResult, advance, finalize, reserve } from "#db/queries/acceptance";
import { acceptsCard, matchesQuote, verifyCustomerLink } from "#utils/cardLink";
import { getWebPaymentsConfig, verifiedSquare } from "#utils/square";
import { cardsEnabled, isStaging, productionCards } from "#utils/staging";
import { recoveryRouter } from "#routes/recovery";

const router = Router();
const unavailable = "Card storage is unavailable.";
const processing = { state: "processing", message: "Do not resubmit. Check your acceptance result or contact us." };

async function limitCards(req, res, next) {
  if (isStaging && !process.env.VERCEL && !process.env.VERCEL_ENV) return next();
  if (!isStaging && !productionCards) return res.status(503).json({ error: unavailable });
  const host = isStaging ? "marte-backend-staging.vercel.app" : new URL(process.env.BACKEND_URL).host;
  if (process.env.NODE_ENV !== "production" || req.get("host") !== host || !req.get("x-real-ip")) {
    return res.status(503).json({ error: unavailable });
  }
  try {
    const limit = await checkRateLimit(isStaging ? "sandbox-cards" : "production-cards", {
      headers: new Headers({ host, "x-real-ip": req.get("x-real-ip") }), timeout: 2000,
    });
    if (limit.rateLimited) return res.status(429).json({ error: "Too many attempts. Wait a minute." });
    if (limit.error || limit.rateLimited !== false) return res.status(503).json({ error: unavailable });
  } catch {
    return res.status(503).json({ error: unavailable });
  }
  next();
}

router.post(["/card-session", "/save-card", "/card-result"], limitCards, async (req, res) => {
  res.set("Cache-Control", "no-store");
  const path = req.path.toLowerCase().replace(/\/$/, "");
  const resultOnly = path === "/card-result";
  if (!resultOnly && !cardsEnabled) return res.status(503).json({ error: unavailable });
  const link = verifyCustomerLink(req.body?.token);
  if (!link) return res.status(400).json({ error: "Invalid or expired customer link. Request a new link." });
  const completed = { state: "completed", amount: link.amount };
  if (resultOnly) {
    const state = await acceptanceResult(link);
    return res.json(state === "completed" ? completed : { state });
  }
  const saving = path === "/save-card";
  const { sourceId, quoteAccepted, consent, authorizationVersion } = req.body;
  if (saving && (quoteAccepted !== true || consent !== true || authorizationVersion !== (isStaging ? "sandbox-v1" : "production-v1") ||
      typeof sourceId !== "string" || !/^cnon:\S{1,16379}$/.test(sourceId))) {
    return res.status(400).json({ error: "Confirm the quote and authorize card storage." });
  }
  const ride = await getRideById(link.rideId);
  if (!matchesQuote(link, ride)) return res.status(409).json({ error: "Quote changed or unavailable." });
  const state = await acceptanceResult(link);
  if (!saving && state === "completed") return res.json(completed);
  if (state !== "unconfirmed") return res.status(409).json({ state, error: "Already submitted. Check your result." });
  if (!acceptsCard(ride)) return res.status(409).json({ error: "Quote is no longer eligible." });
  const provider = await verifiedSquare();
  if (!provider) return res.status(503).json({ error: unavailable });
  if (!saving) {
    const { pickup_location, dropoff_location, hourly_duration, pickup_date, pickup_time, total_cost } = ride;
    return res.json({ data: {
      ride: { pickup_location, dropoff_location, hourly_duration, pickup_date, pickup_time, total_cost },
      square: getWebPaymentsConfig(),
    } });
  }

  let op = await reserve(link);
  if (!op) return res.status(409).json({ error: "Quote changed or already submitted. Check your result." });
  try {
    let customer = op.square_customer_id;
    if (!customer) {
      op = await advance(op, "customer_pending");
      if (!op) return res.status(409).json({ error: "Attempt closed. Reopen your quote." });
      try {
        customer = await provider.createCustomer(op, ride);
      } catch {
        await advance(op, "reconciliation_required");
        return res.status(202).json(processing);
      }
    }
    op = await advance(op, "customer_ready", customer);
    if (op) op = await advance(op, "card_pending");
    if (op?.state !== "card_pending") return res.status(409).json({ error: "Attempt closed. Reopen your quote." });
    let card;
    try {
      card = await provider.createCard(op, sourceId);
    } catch (error) {
      const decline = error.statusCode === 400 && error.errors?.length &&
        error.errors.every(e => ["CARD_DECLINED", "INVALID_EXPIRATION", "CVV_FAILURE", "ADDRESS_VERIFICATION_FAILURE"].includes(e.code));
      const changed = await advance(op, decline ? "failed" : "reconciliation_required");
      if (changed?.state === "failed") {
        return res.status(422).json({ state: "declined", error: isStaging ? "Card declined. Try another Sandbox test card." : "Card declined. Try another card." });
      }
      return res.status(202).json(processing);
    }
    await finalize(op, card);
    return res.json(completed);
  } catch {
    console.error("Card acceptance needs review.");
    return res.status(202).json(processing);
  }
});

if (productionCards) router.use("/acceptance", recoveryRouter);
if (isStaging) router.use((_req, res) => res.status(503).json({ error: unavailable }));

export default router;
