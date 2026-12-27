import { Router } from "express";
import requireUser from "#middleware/requireUser";
import { getRideById } from "#db/queries/rides";
import { getSmsPreference, hasSimulatedQuote, listSimulatedMessages, simulateQuote } from "#db/queries/smsOptStatus";
import { acceptsCard, buildCardLinkUrl, createCardLinkToken, customerLink, matchesQuote, quoteExpired, verifyCardLinkToken } from "#utils/cardLink";
import { sandboxCards } from "#utils/staging";
import { verifiedSandbox } from "#utils/square";
import { advance, finalize, pendingAcceptances, pendingOperation } from "#db/queries/acceptance";

const router = Router();
router.use(requireUser, (req, res, next) => {
  res.set("Cache-Control", "no-store");
  if (req.user.role !== "admin") return res.sendStatus(403);
  next();
});

router.get("/", async (req, res) => {
  res.json({ data: await listSimulatedMessages(), sandboxCards, pending: await pendingAcceptances() });
});

router.post("/acceptance/:id/reconcile", async (req, res) => {
  if (!sandboxCards) return res.status(503).json({ error: "Sandbox cards disabled." });
  const op = await pendingOperation(req.params.id);
  if (!op) return res.status(409).json({ error: "Attempt already closed. Refresh the outbox." });
  if (!op.recoverable) return res.status(409).json({ error: "Still processing. Wait 90 seconds and refresh." });
  if (["reserved", "customer_pending", "customer_ready"].includes(op.state) ||
      (op.state === "reconciliation_required" && !op.square_customer_id)) {
    if (req.body?.closeBeforeCard !== true) return res.status(409).json({ error: "Confirm pre-card recovery." });
    let customer = op.square_customer_id;
    if (!customer && op.state !== "reserved") {
      try {
        const provider = await verifiedSandbox();
        customer = await provider?.findCustomer(op);
      } catch {
        return res.status(503).json({ error: "Customer lookup unavailable. Attempt remains locked." });
      }
      if (!customer) return res.status(409).json({ error: "Customer unresolved. Keep locked and verify with Square." });
    }
    // No card write is possible until the worker wins the customer_ready -> card_pending transition.
    if (!(await advance(op, "failed", customer))) {
      return res.status(409).json({ error: "Refresh and confirm closing this pre-card attempt." });
    }
    return res.json({ state: "failed" });
  }
  const provider = await verifiedSandbox();
  if (!provider) return res.status(503).json({ error: "Sandbox configuration unavailable." });
  try {
    const card = await provider.findCard(op);
    if (!card) return res.status(409).json({ error: "Card outcome unresolved. Keep locked and verify with Square." });
    await finalize(op, card);
    return res.json({ state: "completed" });
  } catch {
    return res.status(503).json({ error: "Cannot verify storage. Refresh before reconciling again." });
  }
});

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
