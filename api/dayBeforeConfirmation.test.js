import express from "express";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";

vi.mock("#db/queries/rides", () => ({
  getRideById: vi.fn(), createRide: vi.fn(), updateRideStatus: vi.fn(), updatePaidStatus: vi.fn(),
  getRidesByPhoneNumber: vi.fn(),
}));
vi.mock("#db/queries/smsOptStatus", () => ({
  isOptedIn: vi.fn(), getSmsPreference: vi.fn(), markOptInMessageSent: vi.fn(),
}));
vi.mock("#db/queries/payments", () => ({ markCardLinkSent: vi.fn() }));
vi.mock("#utils/sms", async (importOriginal) => ({
  ...await importOriginal(),
  sendRideRequestNotificationToAdmin: vi.fn(),
  sendRideConfirmationToCustomer: vi.fn(),
}));
import { createRide, getRideById, getRidesByPhoneNumber, updateRideStatus, updatePaidStatus } from "#db/queries/rides";
import { getSmsPreference, isOptedIn, markOptInMessageSent } from "#db/queries/smsOptStatus";
import { verifyCardLinkToken } from "#utils/cardLink";

const ride = {
  id: 42, status: "approved", phone_number: "+12025550101", first_name: "Test",
  last_name: "Rider", pickup_date: "2026-12-01", pickup_time: "05:30:00",
  pickup_location: "Station", dropoff_location: "Airport", num_passengers: 2,
  total_cost: "125.00", special_requests: "Booster seat", notes: "Private note",
};
const request = globalThis.fetch;
const provider = vi.fn();
let server;

beforeAll(async () => {
  for (const key of ["ACCOUNT_SID", "API_KEY_SID", "API_KEY_SECRET", "PHONE_NUMBER"]) {
    vi.stubEnv(`TWILIO_${key}`, "test");
  }
  vi.stubGlobal("fetch", provider);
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
  provider.mockReset().mockImplementation(() => Response.json({ sid: "mock" }));
  getRideById.mockResolvedValue(ride);
  isOptedIn.mockResolvedValue(true);
});
function submit(body, role = "admin", path = "/42/day-before-confirmation", method = "POST") {
  return request(`http://127.0.0.1:${server.address().port}${path}`, {
    method, headers: { "Content-Type": "application/json", "test-role": role },
    body: JSON.stringify(body),
  });
}

it("records luggage and only keeps an invoice email for email delivery", async () => {
  createRide.mockResolvedValue(ride);
  for (const method of ["email", "text"]) {
    const body = { ...ride, luggage_count: 0, invoice_delivery: method, invoice_email: " rider@example.org " };
    expect((await submit(body, "user", "/")).status).toBe(201);
    expect(createRide).toHaveBeenLastCalledWith(undefined, expect.objectContaining({
      luggage_count: 0, invoice_delivery: method,
      invoice_email: method === "email" ? "rider@example.org" : null,
    }), null);
  }
});

it("rejects invalid luggage and invoice choices before creating a ride", async () => {
  for (const fields of [
    { luggage_count: -1 }, { luggage_count: 1.5 }, { invoice_delivery: "mail" },
    { invoice_delivery: "email" }, { invoice_delivery: "email", invoice_email: "invalid" },
  ]) {
    expect((await submit({ ...ride, ...fields }, "user", "/")).status).toBe(400);
  }
  expect(createRide).not.toHaveBeenCalled();
});

it("keeps invoice details out of public phone lookups", async () => {
  getRidesByPhoneNumber.mockResolvedValue([{ ...ride, invoice_delivery: "email", invoice_email: "rider@example.org" }]);
  const response = await submit(undefined, "user", `/phone/${ride.phone_number}`, "GET");
  expect((await response.json()).data).toEqual([ride]);
});

it("keeps a no-text booking silent through scheduling and subsequent ride updates", async () => {
  const silent = { ...ride, sms_disabled: true, status: "pending" };
  createRide.mockResolvedValue(silent);
  const result = await submit({ ...silent, total_cost: "", sms_consent: false }, "admin", "/schedule");
  expect(result.status).toBe(201);
  expect(createRide).toHaveBeenCalledWith(null, expect.objectContaining({ sms_disabled: true }), null);
  expect(markOptInMessageSent).not.toHaveBeenCalled();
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
  const data = { ...ride, status: "price_pending", flight_information: "DL123" };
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
  const token = sms.get("Body").match(/https:\/\/marte\.example\/save-card\/(\S+)/)[1];
  expect(verifyCardLinkToken(token)).toMatchObject({ rideId: 42, amount: "125.00" });
});

it("refuses unauthorized, invalid and opted-out admin scheduling without sending", async () => {
  const body = { ...ride, sms_consent: true };
  expect((await submit(body, "user", "/schedule")).status).toBe(403);
  expect((await submit({ ...body, total_cost: -1 }, "admin", "/schedule")).status).toBe(400);
  getSmsPreference.mockResolvedValue(false);
  expect((await submit(body, "admin", "/schedule")).status).toBe(409);
  expect(provider).not.toHaveBeenCalled();
});

it.each([{}, {driverName:"Lee"}, {driverPhone:"202-555-0102"}, {driverName:"Lee", driverPhone:"202-555-0102"}])(
  "submits the itinerary with only the supplied driver fields: %o", async (fields) => {
    expect((await submit(fields)).status).toBe(200);
    expect(provider).toHaveBeenCalledTimes(1);
    const sms = new URLSearchParams(provider.mock.calls[0][1].body);
    expect(sms.get("To")).toBe(ride.phone_number);
    const text = sms.get("Body");
    for (const part of ["Ride #42", "Test Rider", "Dec 1, 2026 at 5:30 AM", "Station", "Airport", "Passengers: 2", "$125.00", "Booster seat"]) {
      expect(text).toContain(part);
    }
    expect(text.includes("Driver: Lee")).toBe(Boolean(fields.driverName));
    expect(text.includes("Driver phone: 202-555-0102")).toBe(Boolean(fields.driverPhone));
    expect(text).not.toContain(ride.notes);
  },
);

it("does not send without admin access, an approved ride and SMS consent", async () => {
  expect((await submit({}, "user")).status).toBe(403);
  getRideById.mockResolvedValueOnce({...ride, status:"cancelled"});
  expect((await submit({})).status).toBe(409);
  isOptedIn.mockResolvedValue(false);
  expect((await submit({})).status).toBe(409);
  expect(provider).not.toHaveBeenCalled();
});
