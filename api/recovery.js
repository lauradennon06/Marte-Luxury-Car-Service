import { Router } from "express";
import requireUser from "#middleware/requireUser";
import { cardsEnabled } from "#utils/staging";
import { verifiedSquare } from "#utils/square";
import { advance, finalize, pendingAcceptances, pendingOperation } from "#db/queries/acceptance";

export const recoveryRouter = Router();
recoveryRouter.use(requireUser, (req, res, next) => {
  res.set("Cache-Control", "no-store");
  if (req.user.role !== "admin") return res.sendStatus(403);
  if (!cardsEnabled) return res.status(503).json({ error: "Card storage disabled." });
  next();
});

recoveryRouter.get("/", async (_req, res) => {
  res.json({ pending: await pendingAcceptances() });
});

recoveryRouter.post("/:id/reconcile", async (req, res) => {
  const op = await pendingOperation(req.params.id);
  if (!op) return res.status(409).json({ error: "Attempt already closed. Refresh the list." });
  if (!op.recoverable) return res.status(409).json({ error: "Still processing. Wait 90 seconds and refresh." });
  if (["reserved", "customer_pending", "customer_ready"].includes(op.state) ||
      (op.state === "reconciliation_required" && !op.square_customer_id)) {
    if (req.body?.closeBeforeCard !== true) return res.status(409).json({ error: "Confirm pre-card recovery." });
    let customer = op.square_customer_id;
    if (!customer && op.state !== "reserved") {
      try {
        const provider = await verifiedSquare();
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
  const provider = await verifiedSquare();
  if (!provider) return res.status(503).json({ error: "Square configuration unavailable." });
  try {
    const card = await provider.findCard(op);
    if (!card) return res.status(409).json({ error: "Card outcome unresolved. Keep locked and verify with Square." });
    await finalize(op, card);
    return res.json({ state: "completed" });
  } catch {
    return res.status(503).json({ error: "Cannot verify storage. Refresh before reconciling again." });
  }
});
