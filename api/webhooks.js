import { Router } from "express";
import { getUnconfirmedRideIdsByPhone } from "#db/queries/rides";
import { sendCancellationReviewToAdmin } from "#utils/sms";
import {
  isOptedIn,
  setOptInStatus,
  logSMSMessage,
} from "#db/queries/smsOptStatus";
import {
  sendOptOutConfirmationSMS,
  sendOptInConfirmationSMS,
} from "#utils/sms";
import fs from "fs";
import path from "path";

const router = Router();

// File-based logging for debugging webhooks
const logFile = path.join(process.cwd(), "webhook-debug.log");
function log(message) {
  const timestamp = new Date().toISOString();
  const logLine = `[${timestamp}] ${message}\n`;
  process.stderr.write(logLine); // Write to stderr (appears in terminal)
  fs.appendFileSync(logFile, logLine); // Also write to file
}

// Health check endpoint to verify webhook router is working
router.get("/health", (req, res) => {
  console.log("✅ Webhook health check called");
  res.json({ status: "ok", message: "Webhook router is working" });
});

// POST /webhooks/twilio/sms - Receive incoming SMS from Twilio
router.post("/twilio/sms", async (req, res) => {
  try {
    const { MessageSid, From, To, Body, NumMedia } = req.body;

    log("📨 Incoming SMS from Twilio:");
    log(`  From: ${From}`);
    log(`  To: ${To}`);
    log(`  Message: ${Body}`);
    log(`  Message SID: ${MessageSid}`);
    log(`  Media: ${NumMedia || 0} attachments`);

    // Parse customer response
    const response = Body.trim().toUpperCase();

    // Log the inbound message
    await logSMSMessage(From, "inbound", Body, "customer_reply", null, MessageSid);

    // Handle OPT OUT
    if (response === "OPT OUT") {
      await setOptInStatus(From, false);
      await sendOptOutConfirmationSMS(From);
      log(`✅ Customer ${From} opted OUT`);
      return res.type("application/xml").send("<Response/>");
    }

    // Handle OPT IN
    if (response === "OPT IN") {
      await setOptInStatus(From, true);
      await sendOptInConfirmationSMS(From);
      log(`✅ Customer ${From} opted IN`);
      return res.type("application/xml").send("<Response/>");
    }

    // Handle DECLINE (booking cancellation)
    if (response === "DECLINE") {
      const adminPhoneNumber = process.env.ADMIN_PHONE_NUMBER;
      if (!adminPhoneNumber) {
        throw new Error("ADMIN_PHONE_NUMBER is required for cancellation notifications");
      }
      const matchingIds = await getUnconfirmedRideIdsByPhone(From);
      await sendCancellationReviewToAdmin(adminPhoneNumber, From, matchingIds);
      
      const declineMessage = `Your request has been declined. If you have any questions, please contact us at 914-906-5308 or info@martecarservice.com.`;
      
      // Send decline confirmation using TwiML
      const twiml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Message>${declineMessage}</Message>
</Response>`;

      log(`✅ Customer ${From} declined booking`);
      res.type("application/xml");
      return res.send(twiml);
    }

    // Handle unrecognized responses
    let replyText = "Thank you for your message! Our team will respond shortly.";

    // Accepting a quote requires saving a card through the secure link, not a text reply
    if (response === "CONFIRM") {
      replyText =
        "To accept your quote, please open the secure link in your quote text to save your card on file. Never text your card details.";
    } else if (response === "STOP") {
      // STOP is handled by Twilio automatically, but we still acknowledge it
      replyText = "You will no longer receive messages from Marte Luxury Car Service.";
    }

    // Respond to Twilio with TwiML
    const twiml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Message>${replyText}</Message>
</Response>`;

    res.type("application/xml");
    res.send(twiml);
  } catch (error) {
    log("❌ Error handling Twilio webhook:" + error.message);
    log(error.stack);
    res.status(500).send("Error processing message");
  }
});

// POST /webhooks/twilio/call - Receive incoming calls from Twilio (optional)
router.post("/twilio/call", (req, res) => {
  try {
    const { CallSid, From, To, CallStatus } = req.body;

    console.log("📞 Incoming call from Twilio:");
    console.log(`  From: ${From}`);
    console.log(`  To: ${To}`);
    console.log(`  Status: ${CallStatus}`);
    console.log(`  Call SID: ${CallSid}`);

    // Respond with TwiML
    const twiml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say>Thank you for calling Marte Luxury Car Service. Please hold while we connect you.</Say>
</Response>`;

    res.type("application/xml");
    res.send(twiml);
  } catch (error) {
    console.error("❌ Error handling call webhook:", error.message);
    res.status(500).send("Error processing call");
  }
});

export default router;
