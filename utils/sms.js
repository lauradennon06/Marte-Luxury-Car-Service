import { isStaging, productionReady, stagingOrigin } from "#utils/staging";
import { getSmsPreference, logSMSMessage } from "#db/queries/smsOptStatus";
import { formatPhoneNumber } from "#utils/phone";

const accountSid = process.env.TWILIO_ACCOUNT_SID;
const website = isStaging ? stagingOrigin : process.env.FRONTEND_URL?.replace(/\/+$/, "");
const apiKeySid = process.env.TWILIO_API_KEY_SID;
const apiKeySecret = process.env.TWILIO_API_KEY_SECRET;
const twilioPhoneNumber = process.env.TWILIO_PHONE_NUMBER;
const twilioConfigured =
  accountSid && apiKeySid && apiKeySecret && twilioPhoneNumber;

// Format time from "HH:MM:SS" or "HH:MM" to "h:mm AM/PM"
function formatTimeToAmPm(timeString) {
  if (!timeString) return "";

  // Extract hours and minutes (handle both "HH:MM:SS" and "HH:MM" formats)
  const [hours, minutes] = timeString.split(":").slice(0, 2);
  const hour = parseInt(hours, 10);
  const min = minutes;

  const isPM = hour >= 12;
  const displayHour = hour % 12 || 12;
  const ampm = isPM ? "PM" : "AM";

  return `${displayHour}:${min} ${ampm}`;
}

// Create Basic Auth header for Twilio API
function getAuthHeader() {
  const credentials = `${apiKeySid}:${apiKeySecret}`;
  const encoded = Buffer.from(credentials).toString("base64");
  return `Basic ${encoded}`;
}

function requireProductionSMS() {
  if (isStaging || !productionReady) throw new Error("SMS delivery disabled outside verified production.");
}

// Send SMS via Twilio REST API
async function sendSMS(toNumber, message) {
  requireProductionSMS();
  // Format the phone number to E.164 format
  const formattedNumber = formatPhoneNumber(toNumber);

  if (!twilioConfigured) {
    throw new Error("Twilio is not configured.");
  }

  try {
    const url = `https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Messages`;

    const formData = new URLSearchParams();
    formData.append("From", twilioPhoneNumber);
    formData.append("To", formattedNumber);
    formData.append("Body", message);

    const response = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: getAuthHeader(),
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: formData.toString(),
    });

    // Twilio can echo the message, including a signed card link. Never propagate it.
    await response.body?.cancel();
    if (!response.ok) {
      throw new Error(`Twilio API error (${response.status})`);
    }

    console.log("SMS sent.");
    return true;
  } catch (error) {
    console.error("❌ Error sending SMS.");
    throw error;
  }
}

async function sendRideSMS(phone, rideId, message, type) {
  await sendSMS(phone, message);
  // Never persist signed links, even when the provider accepts the message.
  const history = type === "quote" ? `Quote sent for ride #${rideId}.` : message;
  await logSMSMessage(phone, "outbound", history, type, rideId);
  return true;
}

// Form consent applies to this booking only. A later STOP always takes precedence.
async function sendBookingSMS(customerPhone, ride, message, type) {
  requireProductionSMS();
  if (ride.sms_disabled || !ride.sms_consent_at || customerPhone !== ride.phone_number ||
      await getSmsPreference(ride.phone_number) === false) return false;
  return sendRideSMS(ride.phone_number, ride.id, message, type);
}

function rideDestinationLine(ride) {
  return ride.hourly_duration
    ? `Hourly chauffeur: ${ride.hourly_duration} hours requested`
    : `To: ${ride.dropoff_location}`;
}

function rideRouteSummary(ride) {
  return ride.hourly_duration
    ? `${ride.pickup_location} (${rideDestinationLine(ride)})`
    : `${ride.pickup_location} → ${ride.dropoff_location}`;
}

function confirmedRideLines(ride) {
  const date =
    typeof ride.pickup_date === "string" &&
    /^\d{4}-\d{2}-\d{2}$/.test(ride.pickup_date)
      ? new Date(`${ride.pickup_date}T00:00:00`)
      : new Date(ride.pickup_date);
  const pickupDate = date.toLocaleDateString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    year: "numeric",
  });
  return [
    `Rider: ${ride.first_name} ${ride.last_name}`,
    `Pickup: ${pickupDate} at ${formatTimeToAmPm(ride.pickup_time)}`,
    `From: ${ride.pickup_location}`,
    rideDestinationLine(ride),
    `Passengers: ${ride.num_passengers}`,
    ...(ride.flight_information ? [`Flight: ${ride.flight_information}`] : []),
    ...(ride.total_cost != null
      ? [`Quoted fare: $${Number(ride.total_cost).toFixed(2)}`]
      : []),
    ...(ride.special_requests?.trim()
      ? [`Special requests: ${ride.special_requests.trim()}`]
      : []),
  ];
}

export function rideApprovalMessage(rideDetails) {
  return [
    "Your ride is now confirmed!",
    "",
    ...confirmedRideLines(rideDetails),
    "",
    "We will send your driver details and final confirmation the day before your ride.",
    "",
    "Need to make a change?",
    "Call +1 (914) 906-5308",
    "Email info@marteluxurycarservice.com",
    "",
    "Please review the cancellation policy in our Terms of Service:",
    `${website}/terms`,
  ].join("\n");
}

export async function sendRideApprovalSMS(customerPhone, rideDetails) {
  try {
    return await sendBookingSMS(customerPhone, rideDetails, rideApprovalMessage(rideDetails), "booking_confirmed");
  } catch (error) {
    console.error("❌ Error sending approval SMS.");
    throw error;
  }
}

export function dayBeforeMessage(
  ride,
  driverName,
  driverPhone,
  plateNumber,
  vehicleType,
) {
  const driverAndVehicle = [
    ...(driverName ? [`Driver: ${driverName}`] : []),
    ...(driverPhone ? [`Driver phone: ${driverPhone}`] : []),
    ...(vehicleType ? [`Vehicle type: ${vehicleType}`] : []),
    ...(plateNumber ? [`License plate: ${plateNumber}`] : []),
  ];
  return [
    "Marte Luxury Car Service: Final ride confirmation",
    "",
    ...confirmedRideLines(ride),
    ...(driverAndVehicle.length ? ["", ...driverAndVehicle] : []),
    "",
    "For changes, call +1 (914) 906-5308.",
  ].join("\n");
}

export async function sendDayBeforeSMS(ride, driverName, driverPhone, plateNumber, vehicleType) {
  if (!twilioConfigured) {
    throw new Error("Twilio is not configured for day-before confirmations");
  }
  return sendBookingSMS(ride.phone_number, ride, dayBeforeMessage(ride, driverName, driverPhone, plateNumber, vehicleType), "day_before_confirmation");
}

export async function sendRideReviewSMS(customerPhone, reviewUrl, rideId) {
  if (!twilioConfigured) {
    throw new Error("Twilio is not configured for ride review requests");
  }
  const message = [
    "Thank you for riding with Marte Luxury Car Service.",
    "Leave us a review on Google:",
    reviewUrl,
    "",
    "Less than a 5 star experience? Email us directly at info@marteluxurycarservice.com. We always appreciate your honest feedback.",
    "",
    "Reply OPT OUT to opt out.",
  ].join("\n");
  return sendRideSMS(customerPhone, rideId, message, "review_request");
}

export async function sendPaymentReminderSMS(customerPhone, rideDetails) {
  try {
    const service = rideDetails.hourly_duration
      ? "Hourly chauffeur ride"
      : `${rideDetails.car_make} ${rideDetails.car_model}`;
    const message = `Payment reminder: ${service} - Total due: $${rideDetails.total_cost}`;
    return await sendBookingSMS(customerPhone, rideDetails, message, "payment_reminder");
  } catch (error) {
    console.error("❌ Error sending payment reminder SMS.");
    throw error;
  }
}

export function rideCompletionMessage(ride) {
  return ride.hourly_duration
    ? "Your hourly chauffeur ride is complete. Thank you for choosing Marte!"
    : "Your chauffeur ride is complete. Thank you for choosing Marte Luxury Car Service!";
}

export async function sendRideCompletionSMS(customerPhone, rideDetails) {
  try {
    return await sendBookingSMS(customerPhone, rideDetails, rideCompletionMessage(rideDetails), "ride_completed");
  } catch (error) {
    console.error("❌ Error sending completion SMS.");
    throw error;
  }
}

export async function sendRideRequestNotificationToAdmin(
  adminPhone,
  rideDetails,
) {
  try {
    const fullName = `${rideDetails.first_name} ${rideDetails.last_name}`;
    const pickupDate = new Date(rideDetails.pickup_date).toLocaleDateString(
      "en-US",
      { weekday: "short", month: "short", day: "numeric" },
    );
    const pickupTime = formatTimeToAmPm(rideDetails.pickup_time);
    const heading = rideDetails.hourly_duration
      ? "NEW HOURLY QUOTE REQUEST"
      : "NEW RIDE REQUEST";
    const message = `${heading}: ${fullName} | ${rideDetails.phone_number} | Pickup: ${rideRouteSummary(rideDetails)} | ${pickupDate} at ${pickupTime} | Log in to confirm: ${website}/admin`;
    return await sendRideSMS(adminPhone, rideDetails.id, `Ride #${rideDetails.id}: ${message}`, "admin_request");
  } catch (error) {
    console.error("❌ Error sending admin notification SMS.");
    throw error;
  }
}

export async function sendRideConfirmationToCustomer(
  customerPhone,
  rideDetails,
) {
  try {
    const acknowledgment = rideDetails.hourly_duration
      ? `Marte Luxury Car Service received your hourly chauffeur quote request for ${rideDetails.hourly_duration} hours. ${
          rideDetails.hourly_duration === "8+"
            ? "We'll contact you to confirm the exact duration and provide a quote."
            : "We'll follow up with a quote shortly."
        }`
      : `Thank you for your ride request with Marte Luxury Car Service. Your request has been received, and you will receive a quote for the ride shortly.`;
    const confirmationMessage = `${acknowledgment}

For assistance, call 914-906-5308 or email info@martecarservice.com.

To cancel this request, reply DECLINE ${rideDetails.id}. Reply OPT OUT to stop texts.`;
    return await sendBookingSMS(customerPhone, rideDetails, confirmationMessage, "ride_confirmation");
  } catch (error) {
    console.error("❌ Error sending confirmation SMS.");
    throw error;
  }
}

// Notify admin that customer accepted the price quote
export async function sendCustomerConfirmedNotificationToAdmin(
  adminPhone,
  rideDetails,
) {
  try {
    const fullName = `${rideDetails.first_name} ${rideDetails.last_name}`;
    const pickupDate = new Date(rideDetails.pickup_date).toLocaleDateString(
      "en-US",
      { weekday: "short", month: "short", day: "numeric" },
    );
    const pickupTime = formatTimeToAmPm(rideDetails.pickup_time);
    const message = `✅ CUSTOMER CONFIRMED: ${fullName} | ${rideDetails.phone_number} | Accepted price quote of $${rideDetails.total_cost} | Route: ${rideRouteSummary(rideDetails)} | ${pickupDate} at ${pickupTime} | Log in to complete: ${website}/admin`;
    return await sendRideSMS(adminPhone, rideDetails.id, message, "admin_customer_confirmed");
  } catch (error) {
    console.error("❌ Error sending customer confirmed notification SMS.");
    throw error;
  }
}

export function sendCancellationReviewToAdmin(
  adminPhone,
  customerPhone,
  rideId,
) {
  return sendRideSMS(
    adminPhone, rideId,
    `Customer ${customerPhone} replied DECLINE for ride #${rideId}. No ride was cancelled automatically. Please review the request in the admin dashboard: ${website}/admin`,
    "admin_decline",
  );
}

// Send ride cancellation notice to customer
export async function sendRideCancellationToCustomer(ride) {
  try {
    const pickupDate =
      ride.pickup_date instanceof Date
        ? ride.pickup_date
        : new Date(`${ride.pickup_date}T00:00:00`);
    const date = pickupDate.toLocaleDateString("en-US", {
      month: "short",
      day: "numeric",
      year: "numeric",
    });
    const message = `Your Marte Luxury Car Service ride has been cancelled.
Pickup: ${date} at ${formatTimeToAmPm(ride.pickup_time)}
From: ${ride.pickup_location}
${rideDestinationLine(ride)}

For assistance, call +1 (914) 906-5308 or email info@martecarservice.com.`;
    return await sendBookingSMS(ride.phone_number, ride, message, "ride_cancelled");
  } catch (error) {
    console.error("❌ Error sending cancellation SMS.");
    throw error;
  }
}

// Send price quote with a link to the secure "Save your card" page
export async function sendPriceQuoteWithCardLink(
  customerPhone,
  rideDetails,
  cardLink,
) {
  try {
    if (!accountSid || !apiKeySid || !apiKeySecret || !twilioPhoneNumber) {
      throw new Error("Twilio is not configured to send price quotes");
    }
    const { total_cost, pickup_location, pickup_date, pickup_time } =
      rideDetails;
    const formattedDate = new Date(pickup_date).toLocaleDateString("en-US", {
      weekday: "short",
      month: "short",
      day: "numeric",
      year: "numeric",
    });
    const formattedTime = formatTimeToAmPm(pickup_time);

    const message = `The subtotal for your trip is: $${total_cost}\n This excludes any processing fees and local taxes.
    Gratuity is not mandatory, but always appreciated. You will have the opportunity to include a tip at the time of payment.

    \n From: ${pickup_location}\n${rideDestinationLine(rideDetails)}\n${formattedDate} at ${formattedTime}\n\nTO DECLINE: reply DECLINE ${rideDetails.id}.\nTO ACCEPT: save your card on file with SQUARE (you will not be charged).\nConfirm your Booking: ${cardLink}\n Never text your card details.`;
    if (!(await sendBookingSMS(customerPhone, rideDetails, message, "quote"))) {
      throw new Error("Quote SMS is not permitted.");
    }
    return true;
  } catch (error) {
    console.error("❌ Error sending price quote with card link SMS.");
    throw error;
  }
}

// Notify admin that customer has saved their card on file
export async function sendCardOnFileConfirmationToAdmin(
  adminPhone,
  customerDetails,
) {
  try {
    const { first_name, last_name, phone_number } = customerDetails;
    const service = customerDetails.hourly_duration
      ? `${rideDestinationLine(customerDetails)} | `
      : "";
    const message = `✅ CARD ON FILE SAVED: ${first_name} ${last_name} | ${phone_number} | ${service}Customer accepted the quote and saved a card. Please log in to confirm the booking: ${website}/admin`;
    return await sendRideSMS(adminPhone, customerDetails.id, `Ride #${customerDetails.id}: ${message}`, "admin_card_saved");
  } catch (error) {
    console.error("❌ Error sending card confirmation to admin SMS.");
    throw error;
  }
}

// Send ride confirmation to customer
export async function sendRideConfirmationSMS(
  customerPhone,
  rideDetails,
  confirmationCode,
) {
  try {
    const message = [
      "Your ride is confirmed",
      "",

      ...confirmedRideLines(rideDetails),
      "",
    ].join("\n");
    return await sendBookingSMS(customerPhone, rideDetails, message, "booking_confirmed");
  } catch (error) {
    console.error("❌ Error sending ride confirmation SMS.");
    throw error;
  }
}

// Send opt-out confirmation to customer
export async function sendOptOutConfirmationSMS(customerPhone) {
  try {
    const message = `You've opted out of Marte Luxury Car Service messages. You will no longer receive updates about any rides you may have booked.

To opt back in at any time and resume receiving messages, reply OPT IN.`;
    await sendSMS(customerPhone, message);
    await logSMSMessage(
      customerPhone,
      "outbound",
      message,
      "opt_out_confirmation",
    );
    return true;
  } catch (error) {
    console.error("❌ Error sending opt-out confirmation SMS.");
    throw error;
  }
}

// Send opt-in confirmation to customer
export async function sendOptInConfirmationSMS(customerPhone) {
  try {
    const message = `Welcome back! You've opted in to receive Marte Luxury Car Service messages. You'll now receive updates about your rides and bookings.

To opt out at any time, reply OPT OUT.`;
    await sendSMS(customerPhone, message);
    await logSMSMessage(
      customerPhone,
      "outbound",
      message,
      "opt_in_confirmation",
    );
    return true;
  } catch (error) {
    console.error("❌ Error sending opt-in confirmation SMS.");
    throw error;
  }
}
