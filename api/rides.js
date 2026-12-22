import { Router } from "express";
import requireUser from "#middleware/requireUser";
import requireBody from "#middleware/requireBody";
import {
  createRide,
  getRidesByUserId,
  getRideById,
  getRidesByPhoneNumber,
  getAllRides,
  updateRideStatus,
  updateRideTotalCost,
  updatePaidStatus,
  updateRide,
  updateRideAdmin,
  deleteRide,
  getRideStatistics,
} from "#db/queries/rides";
import {
  sendRideApprovalSMS,
  sendDayBeforeSMS,
  sendPaymentReminderSMS,
  sendRideCompletionSMS,
  sendRideRequestNotificationToAdmin,
  sendRideConfirmationToCustomer,
  sendPriceQuoteWithCardLink,
  sendRideCancellationToCustomer,
} from "#utils/sms";
import { createCardLinkToken, buildCardLinkUrl } from "#utils/cardLink";
import { markCardLinkSent } from "#db/queries/payments";
import { getSmsPreference, isOptedIn, markOptInMessageSent } from "#db/queries/smsOptStatus";

const router = Router();

router.post("/:id/day-before-confirmation", requireUser, async (req, res) => {
  if (req.user.role !== "admin") {
    return res.status(403).json({ error: "Admin access required." });
  }
  const { driverName = "", driverPhone = "" } = req.body ?? {};
  if (typeof driverName !== "string" || driverName.length > 100 || /[\r\n]/.test(driverName) ||
      typeof driverPhone !== "string" || driverPhone.length > 30 ||
      (driverPhone.trim() && (!/^\+?[\d ().-]+$/.test(driverPhone.trim()) ||
        !/^\d{7,15}$/.test(driverPhone.replace(/\D/g, ""))))) {
    return res.status(400).json({ error: "Enter a valid driver name and phone number, or leave them blank." });
  }
  const ride = await getRideById(req.params.id);
  if (!ride) return res.status(404).json({ error: "Ride not found." });
  if (ride.sms_disabled) return res.status(409).json({ error: "Text updates are disabled for this booking." });
  if (ride.status !== "approved") {
    return res.status(409).json({ error: "Only approved rides can receive a day-before confirmation." });
  }
  if (!(await isOptedIn(ride.phone_number))) {
    return res.status(409).json({ error: "Not sent: this number has no current SMS opt-in." });
  }
  try {
    await sendDayBeforeSMS(ride, driverName.trim(), driverPhone.trim());
  } catch (err) {
    console.error("Day-before SMS failed:", err.message);
    return res.status(502).json({ error: "Could not confirm submission to Twilio. Check the messaging log before retrying." });
  }
  res.json({ success: true });
});

const requiredRideFields = requireBody(
    "first_name",
    "last_name",
    "phone_number",
    "pickup_location",
    "dropoff_location",
    "pickup_date",
    "pickup_time",
    "num_passengers",
  );

async function textSavedQuote(ride) {
  if ((await getSmsPreference(ride.phone_number)) === false) {
    throw new Error("Customer opted out of SMS");
  }
  const cardLink = buildCardLinkUrl(createCardLinkToken(ride, ride.total_cost));
  await sendPriceQuoteWithCardLink(ride.phone_number, ride, cardLink);
  await markCardLinkSent(ride.id);
}

function createRideHandler(adminScheduled) {
  return async (req, res, next) => {
    try {
      const {
        first_name,
        last_name,
        phone_number,
        email,
        pickup_location,
        dropoff_location,
        pickup_date,
        pickup_time,
        num_passengers,
        special_requests,
        flight_information,
        luggage_count,
        invoice_delivery,
        invoice_email,
      } = req.body;

      if (luggage_count !== undefined &&
          (!Number.isInteger(luggage_count) || luggage_count < 0 || luggage_count > 2147483647)) {
        return res.status(400).json({ error: "Enter a whole number of bags, starting at zero." });
      }
      if (invoice_delivery !== undefined && !["text", "email"].includes(invoice_delivery)) {
        return res.status(400).json({ error: "Choose text or email for invoice delivery." });
      }
      if (invoice_delivery === "email" &&
          (typeof invoice_email !== "string" || invoice_email.trim().length > 254 ||
           !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(invoice_email.trim()))) {
        return res.status(400).json({ error: "Enter a valid invoice email address." });
      }

      if (flight_information != null &&
          (typeof flight_information !== "string" || flight_information.length > 200)) {
        return res.status(400).json({ success: false, error: "Flight information must be text of 200 characters or fewer." });
      }
      // Get user_id if authenticated, otherwise null
      const userId = req.user ? req.user.id : null;

      let quote = null;
      const noTexts = adminScheduled && req.body.sms_disabled === true;
      if (adminScheduled) {
        if (req.user.role !== "admin") return res.status(403).json({ error: "Admin access required." });
        if ("sms_disabled" in req.body && typeof req.body.sms_disabled !== "boolean") {
          return res.status(400).json({ error: "Invalid booking SMS setting." });
        }
        quote = req.body.total_cost === "" ? null : req.body.total_cost ?? null;
        if (!(noTexts && quote === null) && (!["number", "string"].includes(typeof quote) ||
            !/^\d{1,8}(\.\d{1,2})?$/.test(String(quote)) || Number(quote) <= 0)) {
          return res.status(400).json({ error: "Enter a positive quote amount with up to two decimal places." });
        }
        if (!noTexts && (req.body.sms_consent !== true || (await getSmsPreference(phone_number)) === false)) {
          return res.status(409).json({ error: "Cannot send the quote without customer SMS consent or while the number is opted out." });
        }
      }
      const ride = await createRide(adminScheduled ? null : userId, {
        first_name,
        last_name,
        phone_number,
        email,
        pickup_location,
        dropoff_location,
        pickup_date,
        pickup_time,
        num_passengers,
        special_requests,
        flight_information: flight_information?.trim() || null,
        luggage_count,
        invoice_delivery,
        invoice_email: invoice_delivery === "email" ? invoice_email.trim() : null,
        sms_disabled: noTexts,
      }, quote);

      if (noTexts) return res.status(201).json({ data: ride, quoteSent: false });

      if (adminScheduled) {
        try {
          // The quote replaces the welcome text for this admin-assisted booking.
          await markOptInMessageSent(phone_number);
          await textSavedQuote(ride);
        } catch (err) {
          console.error(`Quote submission could not be confirmed for ride ${ride.id}:`, err.message);
          return res.status(201).json({ data: ride, quoteSent: false,
            warning: `Ride #${ride.id} was saved, but quote submission could not be confirmed. Check Twilio before retrying from this ride.` });
        }
        return res.status(201).json({ data: ride, quoteSent: true });
      }

      // Send SMS notifications
      try {
        // Send admin notification
        const adminPhoneNumber = process.env.ADMIN_PHONE_NUMBER;
        if (adminPhoneNumber) {
          await sendRideRequestNotificationToAdmin(adminPhoneNumber, ride);
        }

        // Send customer confirmation
        await sendRideConfirmationToCustomer(phone_number, ride);
      } catch (smsError) {
        // Log SMS errors but don't fail the request
        console.error("SMS notification error:", smsError.message);
      }

      res.status(201).json({ success: true, data: ride });
    } catch (err) {
      if (err.code === "23505" && err.constraint === "rides_one_unconfirmed_per_phone") {
        return res.status(409).json({
          success: false,
          error: "You already have a ride request awaiting confirmation. Please wait until our team confirms or cancels it before requesting another ride.",
        });
      }
      next(err);
    }
  };
}
router.post("/", requiredRideFields, createRideHandler(false));
router.post("/schedule", requireUser, requiredRideFields, createRideHandler(true));

// GET /rides - Get rides (users see their own, admins see all)
router.get("/", requireUser, async (req, res, next) => {
  try {
    let rides;

    if (req.user.role === "admin") {
      // Admin can filter by status, paid_status, and date range
      const filters = {};
      if (req.query.status) filters.status = req.query.status;
      if (req.query.paid_status) filters.paid_status = req.query.paid_status;
      if (req.query.startDate) filters.startDate = req.query.startDate;
      if (req.query.endDate) filters.endDate = req.query.endDate;

      rides = await getAllRides(filters);
    } else {
      // Regular users see only their own rides
      rides = await getRidesByUserId(req.user.id);
    }

    res.json({ success: true, data: rides });
  } catch (err) {
    next(err);
  }
});

// GET /rides/phone/:phone - Get rides by phone number
router.get("/phone/:phone", async (req, res, next) => {
  try {
    const rides = await getRidesByPhoneNumber(req.params.phone);
    const data = rides.map(({ invoice_email, invoice_delivery, ...ride }) => ride);
    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
});

// GET /rides/stats - Admin dashboard statistics
router.get("/stats", requireUser, async (req, res, next) => {
  try {
    // Check if user is admin
    if (req.user.role !== "admin") {
      return res.status(403).json({ success: false, error: "Unauthorized" });
    }

    const stats = await getRideStatistics();
    res.json({ success: true, data: stats });
  } catch (err) {
    next(err);
  }
});

// GET /rides/:id - Get single ride details
router.get("/:id", requireUser, async (req, res, next) => {
  try {
    const ride = await getRideById(req.params.id);

    if (!ride) {
      return res.status(404).json({ success: false, error: "Ride not found" });
    }

    // Users can only see their own rides, admins can see all
    if (req.user.role !== "admin" && ride.user_id !== req.user.id) {
      return res.status(403).json({ success: false, error: "Unauthorized" });
    }

    res.json({ success: true, data: ride });
  } catch (err) {
    next(err);
  }
});

// PATCH /rides/:id/status - Update ride status (admin only, triggers SMS)
router.patch(
  "/:id/status",
  requireUser,
  requireBody("status"),
  async (req, res, next) => {
    try {
      // Check if user is admin
      if (req.user.role !== "admin") {
        return res.status(403).json({ success: false, error: "Unauthorized" });
      }

      const { status } = req.body;
      const rideId = req.params.id;

      // Get ride details before updating (for SMS)
      const rideDetails = await getRideById(rideId);

      if (!rideDetails) {
        return res
          .status(404)
          .json({ success: false, error: "Ride not found" });
      }

      // Update the ride status
      const updatedRide = await updateRideStatus(rideId, status);
      if (updatedRide.sms_disabled) return res.json({ success: true, data: updatedRide });

      // Send SMS based on status change
      if (status === "approved") {
        try {
          await sendRideApprovalSMS(rideDetails.phone_number, rideDetails);
        } catch (smsErr) {
          console.error("SMS failed but ride was updated:", smsErr);
          // Don't fail the request if SMS fails, but log it
        }
      } else if (status === "completed") {
        try {
          await sendRideCompletionSMS(rideDetails.phone_number, rideDetails);
        } catch (smsErr) {
          console.error("SMS failed but ride was updated:", smsErr);
        }
      } else if (status === "cancelled") {
        try {
          await sendRideCancellationToCustomer(updatedRide);
        } catch (smsErr) {
          console.error("SMS failed but ride was updated:", smsErr);
        }
      }

      res.json({ success: true, data: updatedRide });
    } catch (err) {
      next(err);
    }
  },
);

// PATCH /rides/:id/paid-status - Update paid status (admin only, sends reminder if unpaid)
router.patch(
  "/:id/paid-status",
  requireUser,
  requireBody("paid_status"),
  async (req, res, next) => {
    try {
      // Check if user is admin
      if (req.user.role !== "admin") {
        return res.status(403).json({ success: false, error: "Unauthorized" });
      }

      const { paid_status } = req.body;
      const rideId = req.params.id;

      // Get ride details before updating
      const rideDetails = await getRideById(rideId);

      if (!rideDetails) {
        return res
          .status(404)
          .json({ success: false, error: "Ride not found" });
      }

      // Update the paid status
      const updatedRide = await updatePaidStatus(rideId, paid_status);

      // Send payment reminder if marked as unpaid
      if (paid_status === "unpaid" && !updatedRide.sms_disabled) {
        try {
          await sendPaymentReminderSMS(rideDetails.phone_number, rideDetails);
        } catch (smsErr) {
          console.error("SMS failed but ride was updated:", smsErr);
        }
      }

      res.json({ success: true, data: updatedRide });
    } catch (err) {
      next(err);
    }
  },
);

// PATCH /rides/:id - Update ride (users can edit pending rides only, admins can edit any ride)
router.patch("/:id", requireUser, async (req, res, next) => {
  try {
    let updatedRide;

    // Admin users can update any ride with ride request fields
    if (req.user.role === "admin") {
      if (req.body.flight_information != null &&
          (typeof req.body.flight_information !== "string" || req.body.flight_information.length > 200)) {
        return res.status(400).json({ error: "Flight information must be text of 200 characters or fewer." });
      }
      const {
        first_name,
        last_name,
        phone_number,
        email,
        pickup_location,
        dropoff_location,
        pickup_date,
        pickup_time,
        num_passengers,
        special_requests,
      } = req.body;

      updatedRide = await updateRideAdmin(req.params.id, {
        flight_information: req.body.flight_information,
        first_name,
        last_name,
        phone_number,
        email,
        pickup_location,
        dropoff_location,
        pickup_date,
        pickup_time,
        num_passengers,
        special_requests,
      });
    } else {
      // Regular users can only update specific fields on pending rides
      const {
        service_description,
        car_make,
        car_model,
        car_year,
        scheduled_date,
        total_cost,
      } = req.body;

      updatedRide = await updateRide(req.params.id, req.user.id, {
        service_description,
        car_make,
        car_model,
        car_year,
        scheduled_date,
        total_cost,
      });
    }

    res.json({ success: true, data: updatedRide });
  } catch (err) {
    next(err);
  }
});

// PATCH /rides/:id/send-price - Text price quote + secure "Save your card" link to customer (admin only)
router.patch(
  "/:id/send-price",
  requireUser,
  requireBody("total_cost"),
  async (req, res, next) => {
    try {
      // Check if user is admin
      if (req.user.role !== "admin") {
        return res.status(403).json({ success: false, error: "Unauthorized" });
      }

      const { total_cost } = req.body;
      const rideId = req.params.id;

      // Get ride details before updating
      const rideDetails = await getRideById(rideId);

      if (!rideDetails) {
        return res
          .status(404)
          .json({ success: false, error: "Ride not found" });
      }

      // Only a pending quote can be (re)sent, and never once a card is saved
      if (rideDetails.sms_disabled) {
        return res.status(409).json({ error: "Text updates are disabled for this booking." });
      }
      if (
        !["pending", "price_pending"].includes(rideDetails.status) ||
        rideDetails.square_card_id
      ) {
        return res.status(400).json({
          success: false,
          error: "A price quote can't be sent for a ride in its current state",
        });
      }

      // Save the total_cost first so the card link is bound to this exact quote
      await updateRideTotalCost(rideId, total_cost);
      const rideWithStatus = await updateRideStatus(rideId, "price_pending");

      try {
        await textSavedQuote(rideWithStatus);
        console.log(`✅ Price quote with card link sent for ride ${rideId}: $${total_cost}`);
      } catch (smsErr) {
        console.error("SMS failed but price status was set:", smsErr);
        return res.status(502).json({ error: "Quote saved, but submission could not be confirmed. Check SMS consent and Twilio before retrying." });
      }

      res.json({ success: true, data: rideWithStatus });
    } catch (err) {
      console.error("Error in send-price endpoint:", err);
      next(err);
    }
  },
);

// DELETE /rides/:id - Delete ride (users can delete pending rides only)
router.delete("/:id", requireUser, async (req, res, next) => {
  try {
    const deleted = await deleteRide(req.params.id, req.user.id, req.user.role);
    res.json({ success: true, message: "Ride deleted", data: deleted });
  } catch (err) {
    next(err);
  }
});

export default router;
