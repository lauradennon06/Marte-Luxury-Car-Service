import { Router } from "express";
import twilio from "twilio";
import { isStaging, productionReady } from "#utils/staging";
import { getUnconfirmedRideIdsByPhone } from "#db/queries/rides";
import { sendCancellationReviewToAdmin } from "#utils/sms";
import {
  getSmsPreference,
  setOptInStatus,
  logSMSMessage,
} from "#db/queries/smsOptStatus";
import {
  sendOptOutConfirmationSMS,
  sendOptInConfirmationSMS,
} from "#utils/sms";

const router = Router();

function verifyTwilioRequest(req, res, next) {
  const authToken = process.env.TWILIO_AUTH_TOKEN?.trim();
  const baseUrl = process.env.TWILIO_WEBHOOK_BASE_URL?.trim();
  const publicUrl = baseUrl && URL.canParse(baseUrl) ? new URL(baseUrl) : null;
  if (!authToken || !publicUrl || publicUrl.protocol !== "https:" || publicUrl.pathname !== "/" ||
      publicUrl.username || publicUrl.password || publicUrl.search || publicUrl.hash) {
    console.error("Twilio webhook validation is not configured.");
    return res.status(503).send("Webhook is not configured");
  }

  const signature = req.get("X-Twilio-Signature");
  // Twilio signs the public HTTPS URL, not the internal URL behind the hosting proxy.
  const callbackUrl = `${publicUrl.origin}${req.originalUrl}`;
  if (!signature || !req.is("application/x-www-form-urlencoded") || !req.body ||
      Object.values(req.body).some(value => typeof value !== "string") ||
      !twilio.validateRequest(authToken, signature, callbackUrl, req.body)) {
    console.warn("Twilio webhook request failed validation.");
    return res.status(403).send("Forbidden");
  }
  next();
}

// Health check endpoint to verify webhook router is working
router.get("/health", (req, res) => {
  console.log("✅ Webhook health check called");
  res.json({ status: "ok", message: "Webhook router is working" });
});

// POST /webhooks/twilio/sms - Receive incoming SMS from Twilio
router.post("/twilio/sms", verifyTwilioRequest, async (req, res) => {
  if (isStaging || !productionReady) return res.type("application/xml").send("<Response/>");
  try {
    const { MessageSid, From, Body } = req.body;
    if (!MessageSid || !From || typeof Body !== "string") {
      console.warn("Twilio SMS webhook is missing required fields.");
      return res.status(400).send("Missing SMS fields");
    }

    // Parse customer response
    const response = Body.trim().toUpperCase();

    // A customer may paste the original quote link into a reply.
    const safeBody = Body.replace(/https?:\/\/\S+\/save-card[#/?]\S+/gi, "[card link removed]");
    const decline = !req.body.OptOutType && response.match(/^DECLINE(?:\s+#?([1-9]\d{0,9}))?$/);
    let rideId = null;
    if (decline) {
      const eligible = await getUnconfirmedRideIdsByPhone(From);
      const requested = decline[1] ? Number(decline[1]) : eligible.length === 1 ? eligible[0] : null;
      if (eligible.includes(requested)) rideId = requested;
    }
    await logSMSMessage(From, "inbound", safeBody, "customer_reply", rideId, MessageSid);

    // Twilio sends its own confirmation for carrier-managed keywords.
    if (req.body.OptOutType === "STOP" || ["STOP", "STOPALL", "UNSUBSCRIBE", "CANCEL", "END", "QUIT", "REVOKE", "OPTOUT"].includes(response)) {
      await setOptInStatus(From, false);
      return res.type("application/xml").send("<Response/>");
    }
    if (req.body.OptOutType === "START" || response === "START" || response === "UNSTOP") {
      await setOptInStatus(From, true);
      return res.type("application/xml").send("<Response/>");
    }

    // Handle OPT OUT
    if (response === "OPT OUT") {
      await setOptInStatus(From, false);
      await sendOptOutConfirmationSMS(From);
      console.info("Twilio SMS opt-out processed.");
      return res.type("application/xml").send("<Response/>");
    }

    // Handle OPT IN
    if (response === "OPT IN") {
      await setOptInStatus(From, true);
      await sendOptInConfirmationSMS(From);
      console.info("Twilio SMS opt-in processed.");
      return res.type("application/xml").send("<Response/>");
    }

    if (await getSmsPreference(From) === false) return res.type("application/xml").send("<Response/>");

    // Handle DECLINE (booking cancellation)
    if (decline) {
      if (!rideId) {
        return res.type("application/xml").send(
          "<Response><Message>No ride was cancelled. Reply DECLINE followed by the ride number from your message, or call 914-906-5308.</Message></Response>",
        );
      }
      const adminPhoneNumber = process.env.ADMIN_PHONE_NUMBER;
      if (!adminPhoneNumber) {
        console.error("ADMIN_PHONE_NUMBER is required for cancellation notifications.");
        return res.status(503).send("Cancellation notification is not configured");
      }
      await sendCancellationReviewToAdmin(adminPhoneNumber, From, rideId);

      const declineMessage = `Your request to decline ride #${rideId} was sent for review. For assistance, call 914-906-5308.`;
      
      // Send decline confirmation using TwiML
      const twiml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Message>${declineMessage}</Message>
</Response>`;

      console.info("Twilio SMS decline processed.");
      res.type("application/xml");
      return res.send(twiml);
    }

    // Handle unrecognized responses
    let replyText = "Thank you for your message! Our team will respond shortly.";

    // Accepting a quote requires saving a card through the secure link, not a text reply
    if (response === "CONFIRM") {
      replyText =
        "To accept your quote, please open the secure link in your quote text to save your card on file. Never text your card details.";
    }

    // Respond to Twilio with TwiML
    const twiml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Message>${replyText}</Message>
</Response>`;

    res.type("application/xml");
    res.send(twiml);
  } catch (error) {
    console.error("Twilio SMS processing failed.");
    res.status(500).send("Error processing message");
  }
});

// POST /webhooks/twilio/call - Receive incoming calls from Twilio (optional)
router.post("/twilio/call", verifyTwilioRequest, (req, res) => {
  if (isStaging || !productionReady) return res.type("application/xml").send("<Response/>");
  const twiml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say>Thank you for calling Marte Luxury Car Service. Please hold while we connect you.</Say>
</Response>`;

  res.type("application/xml").send(twiml);
});

export default router;
