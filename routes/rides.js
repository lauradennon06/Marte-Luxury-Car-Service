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
  saveQuote,
  updatePaidStatus,
  updateRide,
  updateRideAdmin,
  deleteRide,
  getRideStatistics,
} from "#db/queries/rides";
import {
  sendRideApprovalSMS,
  dayBeforeMessage,
  sendDayBeforeSMS,
  sendRideReviewSMS,
  sendPaymentReminderSMS,
  sendRideCompletionSMS,
  sendRideRequestNotificationToAdmin,
  sendRideConfirmationToCustomer,
  sendPriceQuoteWithCardLink,
  sendRideCancellationToCustomer,
} from "#utils/sms";
import { customerLink, quoteExpired } from "#utils/cardLink";
import { isStaging, productionCards } from "#utils/staging";
import { markCardLinkSent } from "#db/queries/payments";
import { getSmsPreference, isOptedIn, simulateMessage, simulateQuote } from "#db/queries/smsOptStatus";

const router = Router();

function newYorkTime() {
  return new Date().toLocaleString("sv-SE", { timeZone: "America/New_York" });
}

router.post("/:id/day-before-confirmation", requireUser, async (req, res) => {
  if (req.user.role !== "admin") {
    return res.status(403).json({ error: "Admin access required." });
  }
  const { driverName = "", driverPhone = "", plateNumber = "", vehicleType = "" } = req.body ?? {};
  if (typeof vehicleType !== "string" || vehicleType.length > 60 || /[\r\n]/.test(vehicleType)) {
    return res.status(400).json({ error: "Enter a vehicle type of 60 characters or fewer on one line, or leave it blank." });
  }
  if (typeof plateNumber !== "string" || plateNumber.length > 20 || /[\r\n]/.test(plateNumber)) {
    return res.status(400).json({ error: "Enter a license plate number of 20 characters or fewer, or leave it blank." });
  }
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
  const details = [driverName.trim(), driverPhone.trim(), plateNumber.trim(), vehicleType.trim()];
  if (isStaging) {
    if (!ride.sms_consent_at) {
      return res.status(409).json({ error: "Not simulated: this booking has no recorded SMS consent." });
    }
    const recorded = await simulateMessage(ride, "day_before_confirmation", dayBeforeMessage(ride, ...details));
    if (!recorded) {
      return res.status(409).json({ error: "Not simulated: check the booking status and current SMS preferences." });
    }
    return res.json({ success: true, delivery: "simulated" });
  }
  try {
    if (!(await sendDayBeforeSMS(ride, ...details))) {
      return res.status(409).json({ error: "Not sent: check booking consent and current SMS preferences." });
    }
  } catch (err) {
    console.error("Day-before SMS failed.");
    return res.status(502).json({ error: "Could not confirm submission to Twilio. Check the messaging log before retrying." });
  }
  res.json({ success: true });
});

router.post("/:id/review-request", requireUser, async (req, res) => {
  if (req.user.role !== "admin") {
    return res.status(403).json({ error: "Admin access required." });
  }
  if (process.env.ENABLE_RIDE_REVIEW_SMS !== "true") {
    return res.status(404).json({ error: "Ride review texts are not enabled." });
  }
  if (req.body?.rideCompleted !== true || req.body?.reviewSmsConsent !== true) {
    return res.status(400).json({ error: "Confirm the ride took place and the customer agreed to a review request by text." });
  }
  const ride = await getRideById(req.params.id);
  if (!ride) return res.status(404).json({ error: "Ride not found." });
  const pickupDate = typeof ride.pickup_date === "string"
    ? ride.pickup_date.slice(0, 10)
    : ride.pickup_date?.toLocaleDateString("sv-SE");
  if (!["approved", "completed"].includes(ride.status) || !pickupDate || !ride.pickup_time ||
      `${pickupDate} ${ride.pickup_time}` >= newYorkTime()) {
    return res.status(409).json({ error: "Review requests are only available after an approved or completed ride's pickup time." });
  }
  if (ride.sms_disabled || !ride.sms_consent_at || !(await isOptedIn(ride.phone_number))) {
    return res.status(409).json({ error: "Not sent: this booking is not opted in to text updates." });
  }
  const reviewUrl = process.env.GOOGLE_REVIEW_URL?.trim();
  if (!reviewUrl || !/^https:\/\/(?:g\.page\/r\/[\w-]+\/review\/?|search\.google\.com\/local\/writereview\?placeid=[\w-]+)$/.test(reviewUrl)) {
    return res.status(503).json({ error: "Configure the Google Business Profile review link before sending." });
  }
  try {
    await sendRideReviewSMS(ride.phone_number, reviewUrl, ride.id);
  } catch (err) {
    console.error("Ride review SMS failed.");
    return res.status(502).json({ error: "Could not confirm submission to Twilio. Check the messaging log before retrying." });
  }
  res.json({ success: true });
});

const requiredRideFields = requireBody(
    "first_name",
    "last_name",
    "phone_number",
    "pickup_location",
    "pickup_date",
    "pickup_time",
    "num_passengers",
  );

function validPrice(value) {
  return ["number", "string"].includes(typeof value) &&
    /^\d{1,8}(\.\d{1,2})?$/.test(String(value)) && Number(value) > 0;
}

function publicRide(ride) {
  const { id, status, pickup_location, dropoff_location, pickup_date, pickup_time,
    hourly_duration, vehicle_type, num_passengers, service_type } = ride;
  return { id, status, pickup_location, dropoff_location, pickup_date, pickup_time,
    hourly_duration, vehicle_type, num_passengers, service_type };
}

async function deliverQuote(ride) {
  try {
    if (isStaging) {
      await simulateQuote(ride);
      return { delivery: "simulated", quoteSent: false };
    }
    const cardLink = customerLink(ride);
    await sendPriceQuoteWithCardLink(ride.phone_number, ride, cardLink);
    await markCardLinkSent(ride.id, ride.quote_version);
    return { delivery: "accepted", quoteSent: true };
  } catch {
    console.error("Quote saved; delivery not confirmed.");
    return {
      delivery: isStaging ? "failed" : "unknown", quoteSent: false,
      warning: isStaging ? "Quote saved. Retry simulation from the outbox." :
        "Quote saved. Check Twilio delivery history before taking further action.",
    };
  }
}

function rideDetailsError({ hourly_duration, vehicle_type, luggage_count, invoice_delivery, invoice_email }) {
  if (hourly_duration !== undefined && !["3", "4", "5", "6", "7", "8+"].includes(hourly_duration)) {
    return "Choose a duration of 3 to 7 hours or 8+ hours.";
  }
  if (vehicle_type !== undefined &&
      !["luxury-sedan", "luxury-suv", "sprinter-van", "wheelchair-accessible", "other"].includes(vehicle_type)) {
    return "Choose a valid vehicle type.";
  }
  if (luggage_count !== undefined &&
      (!Number.isInteger(luggage_count) || luggage_count < 0 || luggage_count > 2147483647)) {
    return "Enter a whole number of bags, starting at zero.";
  }
  if (invoice_delivery !== undefined && !["text", "email"].includes(invoice_delivery)) {
    return "Choose text or email for invoice delivery.";
  }
  if (invoice_delivery === "email" &&
      (typeof invoice_email !== "string" || invoice_email.trim().length > 254 ||
       !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(invoice_email.trim()))) {
    return "Enter a valid invoice email address.";
  }
}

function createRideHandler(adminScheduled) {
  return async (req, res, next) => {
    try {
      const {
        service_type = req.body.hourly_duration === undefined ? "point-to-point" : "hourly",
        first_name,
        last_name,
        phone_number,
        email,
        pickup_location,
        dropoff_location,
        hourly_duration,
        pickup_date,
        pickup_time,
        num_passengers,
        special_requests,
        flight_information,
        vehicle_type,
        luggage_count,
        invoice_delivery,
        invoice_email,
      } = req.body;

      const error = rideDetailsError(req.body);
      if (error) return res.status(400).json({ error });

      if (!["point-to-point", "airport-transfer", "hourly"].includes(service_type)) {
        return res.status(400).json({ error: "Choose a valid service type." });
      }
      const hourly = service_type === "hourly";
      if (hourly !== (hourly_duration !== undefined)) {
        return res.status(400).json({ error: hourly
          ? "Choose a duration for hourly service."
          : "Requested hours are only available for hourly service." });
      }
      if (!hourly && (typeof dropoff_location !== "string" || !dropoff_location.trim())) {
        return res.status(400).json({ error: "Enter a drop-off location for a point-to-point ride." });
      }
      if (hourly && (typeof pickup_location !== "string" || !pickup_location.trim() ||
          !["number", "string"].includes(typeof num_passengers) ||
          !Number.isInteger(Number(num_passengers)) || Number(num_passengers) < 1 ||
          Number(num_passengers) > 2147483647)) {
        return res.status(400).json({ error: "Enter a pickup location and a positive whole number of passengers." });
      }

      if (!adminScheduled) {
        const now = newYorkTime();
        if (typeof pickup_date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(pickup_date) ||
            typeof pickup_time !== "string" || !/^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/.test(pickup_time) ||
            `${pickup_date} ${pickup_time.padEnd(8, ":00")}` < now) {
          return res.status(400).json({ error: "Choose a valid pickup date and time that hasn't passed in New York." });
        }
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
        if (!(noTexts && quote === null) && !validPrice(quote)) {
          return res.status(400).json({ error: "Enter a positive quote amount with up to two decimal places." });
        }
      }
      if (!noTexts && (req.body.sms_consent !== true || (await getSmsPreference(phone_number)) === false)) {
        return res.status(409).json({ error: "SMS consent is required and the number must not be opted out." });
      }
      if (adminScheduled && !noTexts && !isStaging && !productionCards) {
        return res.status(503).json({ error: "Card acceptance is unavailable. Quote not created." });
      }
      const { submission_id } = req.body;
      if (typeof submission_id !== "string" ||
          !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(submission_id)) {
        return res.status(400).json({ error: "Missing or invalid submission ID. Refresh the booking form." });
      }
      const ride = await createRide(adminScheduled ? null : userId, {
        submission_id,
        submitted_by_admin: adminScheduled ? req.user.id : undefined,
        service_type,
        first_name,
        last_name,
        phone_number,
        email,
        pickup_location,
        dropoff_location: hourly ? null : dropoff_location,
        hourly_duration,
        pickup_date,
        pickup_time,
        num_passengers,
        special_requests,
        flight_information: hourly ? null : flight_information?.trim() || null,
        vehicle_type,
        luggage_count: hourly ? null : luggage_count,
        invoice_delivery,
        invoice_email: invoice_delivery === "email" ? invoice_email.trim() : null,
        sms_disabled: noTexts,
        sms_consent: !noTexts && req.body.sms_consent === true,
      }, quote);

      if (!ride) return res.status(409).json({ error: "This submission ID was already used for another request." });
      if (ride.replayed) {
        return res.json({ success: true, replayed: true, data: adminScheduled ? ride : publicRide(ride),
          quoteSent: false });
      }
      if (noTexts) return res.status(201).json({ data: ride, quoteSent: false });

      if (adminScheduled) {
        const result = await deliverQuote(ride);
        return res.status(201).json({ data: ride, quoteSaved: true, ...result });
      }

      try {
        const adminPhoneNumber = process.env.ADMIN_PHONE_NUMBER;
        if (isStaging) {
          await simulateMessage(ride, "acknowledgment", "Your ride request was received. We will follow up with a quote.");
          if (adminPhoneNumber) await simulateMessage(ride, "admin", "New ride request awaiting review.", adminPhoneNumber);
        } else {
          const notifications = await Promise.allSettled([
            sendRideConfirmationToCustomer(ride.phone_number, ride),
            adminPhoneNumber && sendRideRequestNotificationToAdmin(adminPhoneNumber, ride),
          ]);
          if (notifications.some(result => result.status === "rejected")) {
            console.error("SMS notification error.");
          }
        }
      } catch (smsError) {
        // Log SMS errors but don't fail the request
        console.error("SMS notification error.");
      }

      res.status(201).json({ success: true, data: publicRide(ride) });
    } catch (err) {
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
      rides = (await getRidesByUserId(req.user.id)).map(publicRide);
    }

    res.json({ success: true, data: rides, stagingOutbox: isStaging && req.user.role === "admin",
      productionCards: productionCards && req.user.role === "admin" });
  } catch (err) {
    next(err);
  }
});

// GET /rides/phone/:phone - Get rides by phone number
router.get("/phone/:phone", async (req, res, next) => {
  try {
    const rides = await getRidesByPhoneNumber(req.params.phone);
    const data = rides.map(publicRide);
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

    res.json({ success: true, data: req.user.role === "admin" ? ride : publicRide(ride) });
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
      if (status === "customer_confirmed") {
        return res.status(409).json({ error: "Customer confirmation requires completed card acceptance." });
      }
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
      if (!updatedRide) {
        return res.status(409).json({ error: "Ride changed or not eligible. Only approved rides at or after pickup, or verified Sandbox tests, can be completed." });
      }
      if (!isStaging && !updatedRide.sms_disabled && updatedRide.sms_consent_at) {
        try {
          if (status === "approved") {
            await sendRideApprovalSMS(updatedRide.phone_number, updatedRide);
          } else if (status === "completed") {
            await sendRideCompletionSMS(updatedRide.phone_number, updatedRide);
          } else if (status === "cancelled") {
            await sendRideCancellationToCustomer(updatedRide);
          }
        } catch (smsErr) {
          console.error("SMS failed but ride was updated.");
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
      if (paid_status === "unpaid" && !isStaging && !updatedRide.sms_disabled && updatedRide.sms_consent_at) {
        try {
          await sendPaymentReminderSMS(updatedRide.phone_number, updatedRide);
        } catch (smsErr) {
          console.error("SMS failed but ride was updated.");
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
      const error = rideDetailsError(req.body);
      if (error) return res.status(400).json({ error });
      if (req.body.hourly_duration !== undefined) {
        const ride = await getRideById(req.params.id);
        if (!ride) return res.status(404).json({ error: "Ride not found." });
        if (!ride.hourly_duration) {
          return res.status(400).json({ error: "Only hourly rides have a requested duration." });
        }
      }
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
        hourly_duration: req.body.hourly_duration,
        flight_information: req.body.flight_information,
        vehicle_type: req.body.vehicle_type,
        luggage_count: req.body.luggage_count,
        invoice_delivery: req.body.invoice_delivery,
        invoice_email: req.body.invoice_delivery === "email" ? req.body.invoice_email.trim() : null,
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

    if (!updatedRide) return res.status(409).json({ error: "Ride changed. Refresh before editing." });
    res.json({ success: true, data: req.user.role === "admin" ? updatedRide : publicRide(updatedRide) });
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

      const { total_cost, quote_version } = req.body;
      if (!validPrice(total_cost)) {
        return res.status(400).json({ error: "Enter a positive price with up to two decimal places." });
      }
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

      if (!rideDetails.sms_consent_at || await getSmsPreference(rideDetails.phone_number) === false) {
        return res.status(409).json({ error: "Current booking consent is required for a quote." });
      }
      if (!Number.isInteger(quote_version) || rideDetails.quote_version !== quote_version) {
        return res.status(409).json({ error: "Quote changed. Refresh the ride before quoting again." });
      }
      if (rideDetails.status === "price_pending" && !quoteExpired(rideDetails) &&
          Number(rideDetails.total_cost) === Number(total_cost)) {
        return res.json({ data: rideDetails, quoteSaved: true, delivery: "unchanged" });
      }
      if (!isStaging && !productionCards) {
        return res.status(503).json({ error: "Card acceptance is unavailable. Quote not changed." });
      }
      const saved = await saveQuote(rideDetails, total_cost);
      if (!saved) return res.status(409).json({ error: "Ride changed. Refresh before retrying." });
      res.json({ success: true, quoteSaved: true, data: saved, ...await deliverQuote(saved) });
    } catch (err) {
      console.error("Error in send-price endpoint.");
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
