import {
  isNewCustomer,
  markOptInMessageSent,
  setOptInStatus,
  logSMSMessage,
} from "#db/queries/smsOptStatus";

const accountSid = process.env.TWILIO_ACCOUNT_SID;
const apiKeySid = process.env.TWILIO_API_KEY_SID;
const apiKeySecret = process.env.TWILIO_API_KEY_SECRET;
const twilioPhoneNumber = process.env.TWILIO_PHONE_NUMBER;
const twilioConfigured =
  accountSid && apiKeySid && apiKeySecret && twilioPhoneNumber;

// Format phone number to E.164 format required by Twilio
function formatPhoneNumber(phoneNumber) {
  if (!phoneNumber) return "";

  // Remove all non-digit characters except + at the beginning
  let cleaned = phoneNumber.replace(/\D/g, "");

  // If the number doesn't start with +1, add it (assuming US numbers)
  if (!cleaned.startsWith("1")) {
    cleaned = "1" + cleaned;
  }

  // If it's already 11 digits and starts with 1, use as-is
  // If it's 10 digits, prepend 1
  if (cleaned.length === 10) {
    cleaned = "1" + cleaned;
  }

  // Return in E.164 format
  return `+${cleaned}`;
}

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

// Send SMS via Twilio REST API
async function sendSMS(toNumber, message) {
  // Format the phone number to E.164 format
  const formattedNumber = formatPhoneNumber(toNumber);

  if (!twilioConfigured) {
    console.log(
      `[SMS LOG] To: ${formattedNumber}\nMessage: ${message}\n(SMS credentials not configured)`,
    );
    return true;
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

    const contentType = response.headers.get("content-type");
    const responseText = await response.text();

    if (!response.ok) {
      throw new Error(`Twilio API error (${response.status}): ${responseText}`);
    }

    let data;
    if (contentType && contentType.includes("application/json")) {
      data = JSON.parse(responseText);
    } else if (contentType && contentType.includes("application/xml")) {
      // Extract SID from XML response
      const sidMatch = responseText.match(/<Sid>(.*?)<\/Sid>/);
      data = { sid: sidMatch ? sidMatch[1] : "unknown" };
    } else {
      // Try to parse as JSON, fall back to extracting SID from XML
      try {
        data = JSON.parse(responseText);
      } catch {
        const sidMatch = responseText.match(/<Sid>(.*?)<\/Sid>/);
        data = { sid: sidMatch ? sidMatch[1] : "unknown" };
      }
    }

    console.log(`✅ SMS sent to ${formattedNumber} (SID: ${data.sid})`);
    return true;
  } catch (error) {
    console.error("❌ Error sending SMS:", error.message);
    throw error;
  }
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

export async function sendRideApprovalSMS(customerPhone, rideDetails) {
  try {
    const message = [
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
      "https://marteluxurycarservice.com/terms",
    ].join("\n");
    return await sendSMS(customerPhone, message);
  } catch (error) {
    console.error("❌ Error sending approval SMS:", error.message);
    throw error;
  }
}

export async function sendDayBeforeSMS(
  ride,
  driverName,
  driverPhone,
  plateNumber,
  vehicleType,
) {
  if (!twilioConfigured) {
    throw new Error("Twilio is not configured for day-before confirmations");
  }
  const driverAndVehicle = [
    ...(driverName ? [`Driver: ${driverName}`] : []),
    ...(driverPhone ? [`Driver phone: ${driverPhone}`] : []),
    ...(vehicleType ? [`Vehicle type: ${vehicleType}`] : []),
    ...(plateNumber ? [`License plate: ${plateNumber}`] : []),
  ];
  const message = [
    "Marte Luxury Car Service: Final ride confirmation",
    "",
    ...confirmedRideLines(ride),
    ...(driverAndVehicle.length ? ["", ...driverAndVehicle] : []),
    "",
    "For changes, call +1 (914) 906-5308.",
  ].join("\n");
  return sendSMS(ride.phone_number, message);
}

export async function sendRideReviewSMS(customerPhone, reviewUrl) {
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
  return sendSMS(customerPhone, message);
}

export async function sendPaymentReminderSMS(customerPhone, rideDetails) {
  try {
    const service = rideDetails.hourly_duration
      ? "Hourly chauffeur ride"
      : `${rideDetails.car_make} ${rideDetails.car_model}`;
    const message = `Payment reminder: ${service} - Total due: $${rideDetails.total_cost}`;
    return await sendSMS(customerPhone, message);
  } catch (error) {
    console.error("❌ Error sending payment reminder SMS:", error.message);
    throw error;
  }
}

export async function sendRideCompletionSMS(customerPhone, rideDetails) {
  try {
    const message = rideDetails.hourly_duration
      ? "Your hourly chauffeur ride is complete. Thank you for choosing Marte!"
      : `Completed! Your ${rideDetails.car_make} ${rideDetails.car_model} is ready to pick up. Thank you for choosing Marte!`;
    return await sendSMS(customerPhone, message);
  } catch (error) {
    console.error("❌ Error sending completion SMS:", error.message);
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
    const message = `${heading}: ${fullName} | ${rideDetails.phone_number} | Pickup: ${rideRouteSummary(rideDetails)} | ${pickupDate} at ${pickupTime} | Log in to confirm: https://marteluxurycarservice.com/admin`;
    return await sendSMS(adminPhone, message);
  } catch (error) {
    console.error("❌ Error sending admin notification SMS:", error.message);
    throw error;
  }
}

export async function sendRideConfirmationToCustomer(
  customerPhone,
  rideDetails,
) {
  try {
    const isNew = await isNewCustomer(customerPhone);

    if (isNew) {
      // NEW CUSTOMER FLOW: Send opt-in message first
      const optInMessage = `You've opted in to receive ride updates and booking confirmations from Marte Luxury Car Service. To opt out at any time, reply OPT OUT.`;
      await sendSMS(customerPhone, optInMessage);
      await logSMSMessage(
        customerPhone,
        "outbound",
        optInMessage,
        "opt_in_notification",
        rideDetails.id,
      );
      await markOptInMessageSent(customerPhone);
    }

    const acknowledgment = rideDetails.hourly_duration
      ? `Marte Luxury Car Service received your hourly chauffeur quote request for ${rideDetails.hourly_duration} hours. ${
          rideDetails.hourly_duration === "8+"
            ? "We'll contact you to confirm the exact duration and provide a quote."
            : "We'll follow up with a quote shortly."
        }`
      : `Thank you for your ${isNew ? "request" : "ride request"} with Marte Luxury Car Service. Your request has been received, and you will receive a quote for the ride shortly.`;
    const confirmationMessage = `${acknowledgment}

For assistance, call 914-906-5308 or email info@martecarservice.com.

To cancel this request, reply DECLINE.`;
    await sendSMS(customerPhone, confirmationMessage);
    await logSMSMessage(
      customerPhone,
      "outbound",
      confirmationMessage,
      "ride_confirmation",
      rideDetails.id,
    );

    return true;
  } catch (error) {
    console.error("❌ Error sending confirmation SMS:", error.message);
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
    const message = `✅ CUSTOMER CONFIRMED: ${fullName} | ${rideDetails.phone_number} | Accepted price quote of $${rideDetails.total_cost} | Route: ${rideRouteSummary(rideDetails)} | ${pickupDate} at ${pickupTime} | Log in to complete: https://marteluxurycarservice.com/admin`;
    return await sendSMS(adminPhone, message);
  } catch (error) {
    console.error(
      "❌ Error sending customer confirmed notification SMS:",
      error.message,
    );
    throw error;
  }
}

export function sendCancellationReviewToAdmin(
  adminPhone,
  customerPhone,
  rideIds,
) {
  const matches = rideIds.length
    ? `Unconfirmed ride IDs: ${rideIds.join(", ")}.`
    : "No unconfirmed request matched this number.";
  return sendSMS(
    adminPhone,
    `Customer ${customerPhone} replied DECLINE to withdraw their ride request. ${matches} Please review and cancel the correct request in the admin dashboard. No ride was cancelled automatically.`,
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
    return await sendSMS(ride.phone_number, message);
  } catch (error) {
    console.error("❌ Error sending cancellation SMS:", error.message);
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

    \n From: ${pickup_location}\n${rideDestinationLine(rideDetails)}\n${formattedDate} at ${formattedTime}\n\nTO DECLINE: reply DECLINE.\nTO ACCEPT: save your card on file with SQUARE (you will not be charged).\nConfirm your Booking: ${cardLink}\n Never text your card details.`;
    return await sendSMS(customerPhone, message);
  } catch (error) {
    console.error(
      "❌ Error sending price quote with card link SMS:",
      error.message,
    );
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
    const message = `✅ CARD ON FILE SAVED: ${first_name} ${last_name} | ${phone_number} | ${service}Customer accepted the quote and saved a card. Please log in to confirm the booking: https://marteluxurycarservice.com/admin`;
    return await sendSMS(adminPhone, message);
  } catch (error) {
    console.error(
      "❌ Error sending card confirmation to admin SMS:",
      error.message,
    );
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
    return await sendSMS(customerPhone, message);
  } catch (error) {
    console.error("❌ Error sending ride confirmation SMS:", error.message);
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
    console.error("❌ Error sending opt-out confirmation SMS:", error.message);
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
    console.error("❌ Error sending opt-in confirmation SMS:", error.message);
    throw error;
  }
}
