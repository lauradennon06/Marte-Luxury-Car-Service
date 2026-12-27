import express from "express";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";

const environment = vi.hoisted(() => ({ isStaging: false, productionReady: true, productionCards: true }));
vi.mock("#utils/staging", () => environment);
vi.mock("#db/queries/rides", () => ({
  getRideById: vi.fn(), createRide: vi.fn(), updateRideStatus: vi.fn(), updatePaidStatus: vi.fn(),
  getRidesByPhoneNumber: vi.fn(), updateRideAdmin: vi.fn(),
}));
vi.mock("#db/queries/smsOptStatus", () => ({
  isOptedIn: vi.fn(), getSmsPreference: vi.fn(), logSMSMessage: vi.fn(),
}));
vi.mock("#db/queries/payments", () => ({ markCardLinkSent: vi.fn() }));
import { createRide, getRideById, getRidesByPhoneNumber, updateRideAdmin, updateRideStatus, updatePaidStatus } from "#db/queries/rides";
import { getSmsPreference, isOptedIn, logSMSMessage } from "#db/queries/smsOptStatus";
import { verifyCustomerLink } from "#utils/cardLink";

const ride = {
  id: 42, status: "approved", phone_number: "+12025550101", first_name: "Test",
  sms_consent_at: new Date(),
  last_name: "Rider", pickup_date: "2026-12-01", pickup_time: "05:30:00",
  pickup_location: "Station", dropoff_location: "Airport", num_passengers: 2,
  total_cost: "125.00", special_requests: "Booster seat", notes: "Private note",
};
const quotedRide = { ...ride, status: "price_pending", paid_status: "unpaid", quote_version: 1, quoted_at: new Date() };
const request = globalThis.fetch;
const provider = vi.fn();
let server;

beforeAll(async () => {
  for (const key of ["ACCOUNT_SID", "API_KEY_SID", "API_KEY_SECRET", "PHONE_NUMBER"]) {
    vi.stubEnv(`TWILIO_${key}`, "test");
  }
  vi.stubGlobal("fetch", provider);
  vi.stubEnv("JWT_SECRET", "offline-sms-test");
  vi.stubEnv("ADMIN_PHONE_NUMBER", "");
  vi.stubEnv("FRONTEND_URL", "https://marte.example");
  const { default: router } = await import("./rides.js");
  const app = express();
  app.use(express.json(), (req, res, next) => {
    req.user = { role: req.get("test-role") };
    next();
  }, router);
  await new Promise(resolve => { server = app.listen(0, "127.0.0.1", resolve); });
});
afterAll(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  if (server) await new Promise(resolve => server.close(resolve));
});
beforeEach(() => {
  vi.clearAllMocks();
  environment.productionReady = true;
  getSmsPreference.mockResolvedValue(null);
  provider.mockReset().mockImplementation(() => Response.json({ sid: "mock" }));
  getRideById.mockResolvedValue(ride);
  isOptedIn.mockResolvedValue(true);
});
function submit(body, role = "admin", path = "/42/day-before-confirmation", method = "POST") {
  if (path === "/" || path === "/schedule") body = { submission_id: randomUUID(), ...body };
  return request(`http://127.0.0.1:${server.address().port}${path}`, {
    method, headers: { "Content-Type": "application/json", "test-role": role },
    body: JSON.stringify(body),
  });
}

it("links declined quote notifications to the configured administrator dashboard", async () => {
  const { sendCancellationReviewToAdmin } = await import("#utils/sms");
  await sendCancellationReviewToAdmin("+12025550102", ride.phone_number, ride.id);
  const message = new URLSearchParams(provider.mock.calls[0][1].body).get("Body");
  expect(message).toContain("DECLINE for ride #42.");
  expect(message).toMatch(/https:\/\/marte\.example\/admin$/);
});

it("ends the customer approval text with a link to the cancellation policy", async () => {
  const { sendRideApprovalSMS } = await import("#utils/sms");
  await sendRideApprovalSMS(ride.phone_number, ride);
  expect(provider).toHaveBeenCalledTimes(1);
  const message = new URLSearchParams(provider.mock.calls[0][1].body).get("Body");
  expect(message.trimEnd()).toMatch(
    /Please review the cancellation policy in our Terms of Service:\nhttps:\/\/marte\.example\/terms$/,
  );
});

it("rejects past public pickups and allows later pickups using New York time", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(new Date("2026-12-02T00:30:15Z"));
    createRide.mockResolvedValue(ride);
    for (const [pickup_date, pickup_time, status] of [
      ["2026-11-30", "23:59", 400],
      ["2026-12-01", "19:29", 400],
      ["2026-12-01", "19:30:10", 400],
      ["2026-12-01", "19:31", 201],
      ["2026-12-02", "00:01", 201],
    ]) {
      const response = await submit({ ...ride, pickup_date, pickup_time, sms_consent: true }, "user", "/");
      expect(response.status).toBe(status);
    }
    expect(createRide).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

it("records luggage and only keeps an invoice email for email delivery", async () => {
  createRide.mockResolvedValue(ride);
  for (const method of ["email", "text"]) {
    const body = { ...ride, sms_consent: true, pickup_date: "2099-12-01", luggage_count: 0, invoice_delivery: method, invoice_email: " rider@example.org " };
    expect((await submit(body, "user", "/")).status).toBe(201);
    expect(createRide).toHaveBeenLastCalledWith(undefined, expect.objectContaining({
      luggage_count: 0, invoice_delivery: method,
      invoice_email: method === "email" ? "rider@example.org" : null,
    }), null);
  }
});

it("accepts hourly quotes without a destination and preserves hours, vehicle and invoice preferences", async () => {
  const { dropoff_location: _dropoff, ...pickup } = ride;
  createRide.mockResolvedValue(ride);
  for (const [hourly_duration, vehicle_type, invoice_delivery] of [
    ["3", undefined, "text"], ["8+", "sprinter-van", "email"],
  ]) {
    const body = { ...pickup, sms_consent: true, pickup_date: "2099-12-01", hourly_duration, vehicle_type,
      invoice_delivery, invoice_email: " rider@example.org " };
    expect((await submit(body, "user", "/")).status).toBe(201);
    expect(createRide).toHaveBeenLastCalledWith(undefined, expect.objectContaining({
      hourly_duration, vehicle_type, dropoff_location: null, luggage_count: null, flight_information: null,
      invoice_delivery, invoice_email: invoice_delivery === "email" ? "rider@example.org" : null,
    }), null);
  }
});

it("keeps airport transfers distinct while requiring the same trip details as point-to-point rides", async () => {
  createRide.mockResolvedValue(ride);
  const trip = { ...ride, sms_consent: true, pickup_date: "2099-12-01", flight_information: "DL123" };
  for (const service_type of ["point-to-point", "airport-transfer"]) {
    expect((await submit({ ...trip, service_type }, "user", "/")).status).toBe(201);
    expect(createRide).toHaveBeenLastCalledWith(undefined, expect.objectContaining({
      service_type, dropoff_location: "Airport", flight_information: "DL123",
    }), null);
    expect((await submit({ ...trip, service_type, dropoff_location: null }, "user", "/")).status).toBe(400);
    expect((await submit({ ...trip, service_type, hourly_duration: "3" }, "user", "/")).status).toBe(400);
  }
  expect((await submit({ ...trip, service_type: "hourly" }, "user", "/")).status).toBe(400);
  expect(createRide).toHaveBeenCalledTimes(2);
});

it("rejects invalid hourly durations, invalid passenger counts, and point-to-point requests without a drop-off", async () => {
  const { dropoff_location: _dropoff, ...pickup } = ride;
  for (const details of [{}, { hourly_duration: "2" }, { hourly_duration: "9" },
    { hourly_duration: "3", num_passengers: 0 }]) {
    const response = await submit({ ...pickup, pickup_date: "2099-12-01", ...details }, "user", "/");
    expect(response.status).toBe(400);
    expect((await response.json()).error).toBeTruthy();
  }
  expect(createRide).not.toHaveBeenCalled();
});

it("lets admins edit hourly duration without converting point-to-point rides", async () => {
  const hourly = { ...ride, hourly_duration: "3", dropoff_location: null };
  getRideById.mockResolvedValueOnce(hourly);
  updateRideAdmin.mockResolvedValue({ ...hourly, hourly_duration: "8+" });

  expect((await submit({ hourly_duration: "8+" }, "admin", "/42", "PATCH")).status).toBe(200);
  expect(updateRideAdmin).toHaveBeenCalledWith("42", expect.objectContaining({ hourly_duration: "8+" }));
  expect((await submit({ hourly_duration: "8+" }, "admin", "/42", "PATCH")).status).toBe(400);
  expect(updateRideAdmin).toHaveBeenCalledTimes(1);
});

it("keeps admin vehicle, luggage and invoice choices when scheduling and editing", async () => {
  const details = {
    vehicle_type: "wheelchair-accessible", luggage_count: 3,
    invoice_delivery: "email", invoice_email: "billing@example.org",
  };
  createRide.mockResolvedValue(ride);
  updateRideAdmin.mockResolvedValue(ride);
  expect((await submit({ ...ride, ...details, sms_disabled: true }, "admin", "/schedule")).status).toBe(201);
  expect(createRide).toHaveBeenCalledWith(null, expect.objectContaining(details), ride.total_cost);
  const edits = { vehicle_type: "sprinter-van", luggage_count: 0, invoice_delivery: "text" };
  expect((await submit(edits, "admin", "/42", "PATCH")).status).toBe(200);
  expect(updateRideAdmin).toHaveBeenCalledWith("42", expect.objectContaining({ ...edits, invoice_email: null }));
});

it("rejects invalid ride details before creating or editing a ride", async () => {
  for (const fields of [
    { vehicle_type: "sedan" },
    { luggage_count: -1 }, { luggage_count: 1.5 }, { invoice_delivery: "mail" },
    { invoice_delivery: "email" }, { invoice_delivery: "email", invoice_email: "invalid" },
  ]) {
    expect((await submit({ ...ride, ...fields }, "user", "/")).status).toBe(400);
    expect((await submit(fields, "admin", "/42", "PATCH")).status).toBe(400);
  }
  expect(createRide).not.toHaveBeenCalled();
  expect(updateRideAdmin).not.toHaveBeenCalled();
});

it("keeps invoice details out of public phone lookups", async () => {
  getRidesByPhoneNumber.mockResolvedValue([{ ...ride, user_id: 2, square_customer_id: "customer",
    square_card_id: "card", invoice_delivery: "email", invoice_email: "rider@example.org" }]);
  const response = await submit(undefined, "user", `/phone/${ride.phone_number}`, "GET");
  expect((await response.json()).data).toEqual([{
    id: ride.id, pickup_date: ride.pickup_date, pickup_time: ride.pickup_time,
    pickup_location: ride.pickup_location, dropoff_location: ride.dropoff_location,
    num_passengers: ride.num_passengers, status: ride.status,
  }]);
});

it("keeps a no-text booking silent through scheduling and subsequent ride updates", async () => {
  const silent = { ...ride, sms_disabled: true, status: "pending" };
  createRide.mockResolvedValue(silent);
  const result = await submit({ ...silent, total_cost: "", sms_consent: false }, "admin", "/schedule");
  expect(result.status).toBe(201);
  expect(createRide).toHaveBeenCalledWith(null, expect.objectContaining({ sms_disabled: true }), null);
  expect(getSmsPreference).not.toHaveBeenCalled();
  getRideById.mockResolvedValue(silent);
  expect((await submit({total_cost: 50}, "admin", "/42/send-price", "PATCH")).status).toBe(409);
  for (const status of ["approved", "completed", "cancelled"]) {
    updateRideStatus.mockResolvedValue({...silent, status});
    expect((await submit({status}, "admin", "/42/status", "PATCH")).status).toBe(200);
  }
  updatePaidStatus.mockResolvedValue(silent);
  expect((await submit({paid_status:"unpaid"}, "admin", "/42/paid-status", "PATCH")).status).toBe(200);
  getRideById.mockResolvedValue({ ...silent, status: "approved" });
  expect((await submit({})).status).toBe(409);
  expect(provider).not.toHaveBeenCalled();
});

it("schedules a quoted ride and sends only the card acceptance link, not a request acknowledgment", async () => {
  const data = { ...quotedRide, flight_information: "DL123" };
  createRide.mockResolvedValue(data);
  getSmsPreference.mockResolvedValue(null);
  const result = await submit({ ...data, sms_consent: true }, "admin", "/schedule");
  expect(result.status).toBe(201);
  expect((await result.json()).quoteSent).toBe(true);
  expect(createRide).toHaveBeenCalledWith(null, expect.objectContaining({ flight_information: "DL123" }), "125.00");
  expect(provider).toHaveBeenCalledTimes(1);
  const sms = new URLSearchParams(provider.mock.calls[0][1].body);
  expect(sms.get("To")).toBe(ride.phone_number);
  expect(sms.get("Body")).toContain("$125.00");
  const token = sms.get("Body").match(/https:\/\/marte\.example\/save-card#customer=(\S+)/)[1];
  expect(verifyCustomerLink(token)).toMatchObject({ rideId: 42, amount: "125.00", version: 1 });
});

it("honors a new opt-out between submission and acknowledgment or quote delivery", async () => {
  const data = { ...quotedRide, pickup_date: "2099-12-01" };
  createRide.mockResolvedValue(data);
  for (const path of ["/", "/schedule"]) {
    getSmsPreference.mockResolvedValueOnce(null).mockResolvedValueOnce(false);
    const response = await submit({ ...data, sms_consent: true }, "admin", path);
    expect(response.status).toBe(201);
    if (path === "/schedule") expect((await response.json()).quoteSent).toBe(false);
  }
  expect(provider).not.toHaveBeenCalled();
  expect(logSMSMessage).not.toHaveBeenCalled();
});

it("texts one hourly acknowledgment without confirming the booking or automatically opting in", async () => {
  const hourly = { ...ride, pickup_date: "2099-12-01", hourly_duration: "8+", dropoff_location: null };
  createRide.mockResolvedValue(hourly);
  const { sendRideRequestNotificationToAdmin } = await import("#utils/sms");
  expect((await submit({ ...hourly, sms_consent: true }, "user", "/")).status).toBe(201);
  await sendRideRequestNotificationToAdmin("+12025550100", hourly);
  const messages = provider.mock.calls.map(([, options]) => new URLSearchParams(options.body).get("Body"));
  expect(messages).toHaveLength(2);
  const [customer, admin] = messages;
  expect(customer).toContain("OPT OUT");
  expect(customer).not.toContain("opted in");
  expect(customer).toContain("hourly chauffeur quote request for 8+ hours");
  expect(customer).toContain("confirm the exact duration");
  expect(logSMSMessage).toHaveBeenCalledWith(hourly.phone_number, "outbound", customer, "ride_confirmation", hourly.id);
  expect(admin).toContain("NEW HOURLY QUOTE REQUEST");
  expect(admin).toContain("https://marte.example/admin");
  expect(admin).toContain("Station (Hourly chauffeur: 8+ hours requested)");
  expect(admin).not.toContain("null");
});

it("includes the requested hours instead of a drop-off in the quote and day-before texts", async () => {
  const hourly = { ...ride, hourly_duration: "3", dropoff_location: null };
  createRide.mockResolvedValue({ ...quotedRide, hourly_duration: "3", dropoff_location: null });
  getRideById.mockResolvedValue(hourly);
  getSmsPreference.mockResolvedValue(null);

  expect((await submit({ ...hourly, sms_consent: true }, "admin", "/schedule")).status).toBe(201);
  expect((await submit({ driverName: "Lee" })).status).toBe(200);
  const messages = provider.mock.calls.map(([, options]) => new URLSearchParams(options.body).get("Body"));
  expect(messages).toHaveLength(2);
  for (const text of messages) {
    expect(text).toContain("From: Station");
    expect(text).toContain("Hourly chauffeur: 3 hours requested");
    expect(text).not.toContain("To:");
  }
  expect(messages[0]).toContain("save your card");
  expect(messages[1]).toContain("Driver: Lee");
});

it("refuses unauthorized, invalid and opted-out admin scheduling without sending", async () => {
  const body = { ...ride, sms_consent: true };
  expect((await submit(body, "user", "/schedule")).status).toBe(403);
  expect((await submit({ ...body, total_cost: -1 }, "admin", "/schedule")).status).toBe(400);
  getSmsPreference.mockResolvedValue(false);
  expect((await submit(body, "admin", "/schedule")).status).toBe(409);
  expect(provider).not.toHaveBeenCalled();
});

it.each([
  {}, { driverName: "Lee" }, { driverPhone: "202-555-0102" },
  { plateNumber: " ABC-1234 " }, { plateNumber: "  " },
  { vehicleType: " Luxury SUV " }, { vehicleType: "  " },
  { driverName: "Lee", driverPhone: "202-555-0102", plateNumber: "ABC-1234", vehicleType: "Luxury SUV" },
])(
  "submits the itinerary with only the supplied driver and vehicle fields: %o", async (fields) => {
    expect((await submit(fields)).status).toBe(200);
    expect(provider).toHaveBeenCalledTimes(1);
    const sms = new URLSearchParams(provider.mock.calls[0][1].body);
    expect(sms.get("To")).toBe(ride.phone_number);
    const text = sms.get("Body");
    for (const part of ["Test Rider", "Dec 1, 2026 at 5:30 AM", "Station", "Airport", "Passengers: 2", "$125.00", "Booster seat"]) {
      expect(text).toContain(part);
    }
    expect(text.includes("Driver: Lee")).toBe(Boolean(fields.driverName));
    expect(text.includes("Driver phone: 202-555-0102")).toBe(Boolean(fields.driverPhone));
    if (fields.plateNumber?.trim()) expect(text).toContain("License plate: ABC-1234");
    else expect(text).not.toContain("License plate:");
    if (fields.vehicleType?.trim()) expect(text.split("\n")).toContain("Vehicle type: Luxury SUV");
    else expect(text).not.toContain("Vehicle type:");
    expect(text).not.toContain(ride.notes);
    expect(text).not.toContain(`Ride #${ride.id}`);
  },
);

it("sends a live-mode completion text only after a successful transition and current consent", async () => {
  const finish = () => submit({ status: "completed" }, "admin", "/42/status", "PATCH");
  const completed = { ...ride, status: "completed", sms_consent_at: new Date() };
  updateRideStatus.mockResolvedValueOnce(undefined);
  expect((await finish()).status).toBe(409);
  updateRideStatus.mockResolvedValueOnce({ ...completed, sms_consent_at: null });
  expect((await finish()).status).toBe(200);
  updateRideStatus.mockResolvedValue(completed);
  getSmsPreference.mockResolvedValueOnce(false);
  expect((await finish()).status).toBe(200);
  expect(provider).not.toHaveBeenCalled();
  expect((await finish()).status).toBe(200);
  expect(provider).toHaveBeenCalledTimes(1);
  const body = new URLSearchParams(provider.mock.calls[0][1].body).get("Body");
  expect(body).toContain("Your chauffeur ride is complete");
  expect(body).not.toMatch(/undefined|ready to pick up/);
});

it.each(["approved", "cancelled", "unpaid"])("rechecks booking consent and the updated phone before %s notifications", async status => {
  const payment = status === "unpaid";
  const update = payment ? updatePaidStatus : updateRideStatus;
  const change = () => submit(payment ? { paid_status: status } : { status }, "admin",
    payment ? "/42/paid-status" : "/42/status", "PATCH");
  const updated = { ...ride, phone_number: "(202) 555-0142" };
  update.mockResolvedValueOnce({ ...updated, sms_consent_at: null }).mockResolvedValue(updated);
  expect((await change()).status).toBe(200);
  getSmsPreference.mockResolvedValueOnce(false);
  expect((await change()).status).toBe(200);
  expect(provider).not.toHaveBeenCalled();
  expect((await change()).status).toBe(200);
  expect(getSmsPreference).toHaveBeenLastCalledWith(updated.phone_number);
  expect(provider).toHaveBeenCalledTimes(1);
  expect(new URLSearchParams(provider.mock.calls[0][1].body).get("To")).toBe("+12025550142");
});

it("blocks customer and admin sends outside verified production", async () => {
  environment.productionReady = false;
  const { sendCardOnFileConfirmationToAdmin } = await import("#utils/sms");
  await expect(sendCardOnFileConfirmationToAdmin("+12025550100", ride)).rejects.toThrow();
  expect((await submit({})).status).toBe(502);
  expect(provider).not.toHaveBeenCalled();
});

it("keeps ride numbers out of customer cancellation, hourly payment and completion texts", async () => {
  const { sendRideCancellationToCustomer, sendPaymentReminderSMS, sendRideCompletionSMS } = await vi.importActual("#utils/sms");
  const hourly = { ...ride, hourly_duration: "3", dropoff_location: null };
  await sendRideCancellationToCustomer(ride);
  await sendPaymentReminderSMS(hourly.phone_number, hourly);
  await sendRideCompletionSMS(hourly.phone_number, hourly);
  const messages = provider.mock.calls.map(([, options]) => new URLSearchParams(options.body).get("Body"));
  expect(messages).toHaveLength(3);
  expect(messages[0]).toContain("has been cancelled");
  expect(messages[1]).toContain("Total due: $125.00");
  expect(messages[2]).toContain("hourly chauffeur ride is complete");
  for (const message of messages) expect(message).not.toContain(`#${ride.id}`);
});

it.each([
  ["plateNumber", [123, "A".repeat(21), "ABC\n123"]],
  ["vehicleType", [123, "A".repeat(61), "SUV\nSedan"]],
])("rejects invalid %s before sending a confirmation", async (field, invalidValues) => {
  for (const value of invalidValues) {
    expect((await submit({ [field]: value })).status).toBe(400);
  }
  expect(provider).not.toHaveBeenCalled();
});

it("does not send without admin access, an approved ride and SMS consent", async () => {
  expect((await submit({}, "user")).status).toBe(403);
  getRideById.mockResolvedValueOnce({...ride, status:"cancelled"});
  expect((await submit({})).status).toBe(409);
  getRideById.mockResolvedValueOnce({ ...ride, sms_consent_at: null });
  expect((await submit({})).status).toBe(409);
  getSmsPreference.mockResolvedValue(false);
  expect((await submit({})).status).toBe(409);
  expect(provider).not.toHaveBeenCalled();
});

const reviewPath = "/42/review-request";
const reviewConfirmation = { rideCompleted: true, reviewSmsConsent: true };
const reviewUrl = "https://g.page/r/example/review";
const pastRide = { ...ride, pickup_date: "2020-12-01" };

it("does not send a review text when the release flag is unset, even with a configured link", async () => {
  vi.stubEnv("ENABLE_RIDE_REVIEW_SMS", undefined);
  vi.stubEnv("GOOGLE_REVIEW_URL", reviewUrl);
  getRideById.mockResolvedValue(pastRide);

  expect((await submit(reviewConfirmation, "admin", reviewPath)).status).toBe(404);
  expect(getRideById).not.toHaveBeenCalled();
  expect(provider).not.toHaveBeenCalled();
});

it("sends a manual thank-you and direct Google review link without changing the ride", async () => {
  vi.stubEnv("ENABLE_RIDE_REVIEW_SMS", "true");
  vi.stubEnv("GOOGLE_REVIEW_URL", reviewUrl);
  getRideById.mockResolvedValue(pastRide);

  expect((await submit(reviewConfirmation, "admin", reviewPath)).status).toBe(200);
  expect(provider).toHaveBeenCalledTimes(1);
  const sms = new URLSearchParams(provider.mock.calls[0][1].body);
  expect(sms.get("To")).toBe(ride.phone_number);
  const message = sms.get("Body");
  expect(message).toMatch(/^Thank you for riding with Marte Luxury Car Service\./);
  expect(message.split("\n")).toContain(reviewUrl);
  expect(message).toContain("info@marteluxurycarservice.com");
  expect(message.endsWith("Reply OPT OUT to opt out.")).toBe(true);
  expect(updateRideStatus).not.toHaveBeenCalled();
});

it("blocks review texts without confirmed service and consent, or for ineligible rides", async () => {
  vi.stubEnv("ENABLE_RIDE_REVIEW_SMS", "true");
  vi.stubEnv("GOOGLE_REVIEW_URL", reviewUrl);
  expect((await submit(reviewConfirmation, "user", reviewPath)).status).toBe(403);
  for (const body of [{ rideCompleted: true }, { reviewSmsConsent: true }]) {
    expect((await submit(body, "admin", reviewPath)).status).toBe(400);
  }
  for (const ineligibleRide of [
    { ...pastRide, pickup_date: "2099-12-01" },
    { ...pastRide, status: "cancelled" },
    { ...pastRide, sms_disabled: true },
  ]) {
    getRideById.mockResolvedValueOnce(ineligibleRide);
    expect((await submit(reviewConfirmation, "admin", reviewPath)).status).toBe(409);
  }
  getRideById.mockResolvedValue(pastRide);
  isOptedIn.mockResolvedValue(false);
  expect((await submit(reviewConfirmation, "admin", reviewPath)).status).toBe(409);
  expect(provider).not.toHaveBeenCalled();
});

it("does not send a review text without a configured Google review link", async () => {
  vi.stubEnv("ENABLE_RIDE_REVIEW_SMS", "true");
  getRideById.mockResolvedValue(pastRide);
  for (const url of ["", "https://g.page.example/r/wrong/review"]) {
    vi.stubEnv("GOOGLE_REVIEW_URL", url);
    expect((await submit(reviewConfirmation, "admin", reviewPath)).status).toBe(503);
  }
  expect(provider).not.toHaveBeenCalled();
});
