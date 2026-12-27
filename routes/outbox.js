import { Router } from "express";
import requireUser from "#middleware/requireUser";
import { getRideById } from "#db/queries/rides";
import { getSmsPreference, hasSimulatedQuote, listSimulatedMessages, simulateQuote } from "#db/queries/smsOptStatus";
import { acceptsCard, buildCardLinkUrl, createCardLinkToken, customerLink, matchesQuote, quoteExpired, verifyCardLinkToken } from "#utils/cardLink";
import { sandboxCards } from "#utils/staging";
import { pendingAcceptances } from "#db/queries/acceptance";
import { recoveryRouter } from "#routes/recovery";

const router = Router();
router.use(requireUser, (req, res, next) => {
  res.set("Cache-Control", "no-store");
  if (req.user.role !== "admin") return res.sendStatus(403);
  next();
});

router.get("/", async (req, res) => {
  res.json({ data: await listSimulatedMessages(), sandboxCards, pending: await pendingAcceptances() });
});

router.use("/acceptance", recoveryRouter);

router.post("/preview", async (req, res) => {
  let link;
  try {
    link = verifyCardLinkToken(req.body?.token);
  } catch {
    return res.status(400).json({ error: "Invalid or expired quote link." });
  }
  const ride = await getRideById(link.rideId);
  if (!matchesQuote(link, ride) || !(await eligible(ride))) {
    return res.status(409).json({ error: "Quote no longer available." });
  }
  res.json({ rideId: ride.id, amount: link.amount });
});

async function eligible(ride) {
  return ride.status === "price_pending" && !ride.square_card_id && !ride.sms_disabled &&
    ride.sms_consent_at && !quoteExpired(ride) && await getSmsPreference(ride.phone_number) !== false;
}

router.post("/:rideId/:version/:action", async (req, res) => {
  const { rideId, version, action } = req.params;
  if (!["retry", "open", "customer-link"].includes(action) || !/^[1-9]\d*$/.test(rideId)) return res.sendStatus(404);
  const ride = await getRideById(rideId);
  if (action === "customer-link") {
    if (!sandboxCards) return res.status(503).json({ error: "Sandbox cards disabled." });
    if (!acceptsCard(ride) || String(ride.quote_version) !== version || !(await hasSimulatedQuote(ride))) {
      return res.status(409).json({ error: "Quote changed or unavailable." });
    }
    return res.json({ url: customerLink(ride) });
  }
  if (!ride || String(ride.quote_version) !== version || !(await eligible(ride))) {
    return res.status(409).json({ error: "Quote expired, changed or no longer eligible." });
  }
  if (action === "retry") {
    await simulateQuote(ride);
    return res.json({ delivery: "simulated" });
  }
  if (!(await hasSimulatedQuote(ride))) {
    return res.status(409).json({ error: "Simulate delivery before opening this quote." });
  }
  res.json({ url: buildCardLinkUrl(createCardLinkToken(ride, ride.total_cost)) });
});

export default router;
