import express from "express";
import twilio from "twilio";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";

const environment = vi.hoisted(() => ({ isStaging: false, productionReady: true }));
vi.mock("#utils/staging", () => environment);
vi.mock("#db/queries/rides", () => ({ getUnconfirmedRideIdsByPhone: vi.fn() }));
vi.mock("#db/queries/smsOptStatus", () => ({ getSmsPreference: vi.fn(), logSMSMessage: vi.fn(), setOptInStatus: vi.fn() }));
vi.mock("#utils/sms", () => ({
  sendCancellationReviewToAdmin: vi.fn(),
  sendOptInConfirmationSMS: vi.fn(),
  sendOptOutConfirmationSMS: vi.fn(),
}));

import { getSmsPreference, logSMSMessage, setOptInStatus } from "#db/queries/smsOptStatus";
import { getUnconfirmedRideIdsByPhone } from "#db/queries/rides";
import { sendCancellationReviewToAdmin, sendOptOutConfirmationSMS } from "#utils/sms";
import router from "./webhooks.js";

const publicOrigin = "https://api.example.test";
const authToken = "test-webhook-token";
const smsPath = "/webhooks/twilio/sms";
const sms = { From: "+12025550101", Body: "OPT OUT", MessageSid: "SM-test" };
let server;

beforeAll(async () => {
  const app = express();
  app.use(express.urlencoded({ extended: true }));
  app.use("/webhooks", router);
  await new Promise(resolve => { server = app.listen(0, "127.0.0.1", resolve); });
});
afterAll(async () => {
  await new Promise(resolve => server.close(resolve));
});
beforeEach(() => {
  vi.clearAllMocks();
  environment.productionReady = true;
  vi.stubEnv("TWILIO_AUTH_TOKEN", authToken);
  vi.stubEnv("TWILIO_WEBHOOK_BASE_URL", publicOrigin);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function submit(path, body, signature) {
  return fetch(`http://127.0.0.1:${server.address().port}${path}`, {
    method: "POST",
    headers: signature ? { "X-Twilio-Signature": signature } : {},
    body: new URLSearchParams(body),
  });
}

it("processes a Twilio-signed opt-out using the public HTTPS callback URL", async () => {
  const info = vi.spyOn(console, "info").mockImplementation(() => {});
  const path = `${smsPath}?source=test`;
  const signature = twilio.getExpectedTwilioSignature(authToken, `${publicOrigin}${path}`, sms);
  const response = await submit(path, sms, signature);

  expect(response.status).toBe(200);
  expect(await response.text()).toBe("<Response/>");
  expect(setOptInStatus).toHaveBeenCalledWith(sms.From, false);
  expect(sendOptOutConfirmationSMS).toHaveBeenCalledWith(sms.From);
  expect(logSMSMessage).toHaveBeenCalledWith(sms.From, "inbound", sms.Body, "customer_reply", null, sms.MessageSid);
  expect(info.mock.calls).toEqual([["Twilio SMS opt-out processed."]]);
});

it.each([[" STOP ", false], ["START", true]])("records carrier keyword %s without another reply", async (Body, preference) => {
  const body = { ...sms, Body };
  const signature = twilio.getExpectedTwilioSignature(authToken, `${publicOrigin}${smsPath}`, body);
  expect(await (await submit(smsPath, body, signature)).text()).toBe("<Response/>");
  expect(setOptInStatus).toHaveBeenCalledWith(sms.From, preference);
  expect(sendOptOutConfirmationSMS).not.toHaveBeenCalled();
});

it("does not write preferences or return TwiML messages outside verified production", async () => {
  environment.productionReady = false;
  for (const Body of ["OPT IN", "CONFIRM"]) {
    const body = { ...sms, Body };
    const signature = twilio.getExpectedTwilioSignature(authToken, `${publicOrigin}${smsPath}`, body);
    expect(await (await submit(smsPath, body, signature)).text()).toBe("<Response/>");
  }
  expect(logSMSMessage).not.toHaveBeenCalled();
  expect(setOptInStatus).not.toHaveBeenCalled();
});

it.each([
  ["DECLINE 42", [41, 42], 42],
  ["decline #41", [41, 42], 41],
  ["DECLINE", [41, 42], null],
  ["DECLINE 99", [41], null],
  ["DECLINE", [41], 41],
  ["DECLINE 42", [], null],
])("routes %s only to a matching eligible booking among %j", async (Body, ids, expected) => {
  vi.stubEnv("ADMIN_PHONE_NUMBER", "+12025550102");
  getUnconfirmedRideIdsByPhone.mockResolvedValueOnce(ids);
  const body = { ...sms, Body };
  const signature = twilio.getExpectedTwilioSignature(authToken, `${publicOrigin}${smsPath}`, body);
  const reply = await (await submit(smsPath, body, signature)).text();
  expect(getUnconfirmedRideIdsByPhone).toHaveBeenCalledWith(sms.From);
  expect(logSMSMessage).toHaveBeenCalledWith(sms.From, "inbound", Body, "customer_reply", expected, sms.MessageSid);
  if (expected) {
    expect(sendCancellationReviewToAdmin).toHaveBeenCalledExactlyOnceWith("+12025550102", sms.From, expected);
    expect(reply).toContain(`ride #${expected}`);
  } else {
    expect(sendCancellationReviewToAdmin).not.toHaveBeenCalled();
    expect(reply).toContain("No ride was cancelled");
  }
});

it("suppresses automated replies after an opt-out", async () => {
  getSmsPreference.mockResolvedValueOnce(false);
  const body = { ...sms, Body: "CONFIRM" };
  const signature = twilio.getExpectedTwilioSignature(authToken, `${publicOrigin}${smsPath}`, body);
  expect(await (await submit(smsPath, body, signature)).text()).toBe("<Response/>");
});

it("redacts a signed customer link pasted into a reply", async () => {
  const body = { ...sms, Body: "Help https://marte.example/save-card#customer=private-link" };
  const signature = twilio.getExpectedTwilioSignature(authToken, `${publicOrigin}${smsPath}`, body);
  expect((await submit(smsPath, body, signature)).status).toBe(200);
  expect(logSMSMessage).toHaveBeenCalledWith(sms.From, "inbound", "Help [card link removed]", "customer_reply", null, sms.MessageSid);
});

it("rejects SMS callbacks with missing or invalid signatures before processing", async () => {
  for (const signature of [undefined, "invalid-test-signature"]) {
    expect((await submit(smsPath, sms, signature)).status).toBe(403);
  }
  expect(logSMSMessage).not.toHaveBeenCalled();
  expect(setOptInStatus).not.toHaveBeenCalled();
  expect(sendOptOutConfirmationSMS).not.toHaveBeenCalled();
});

it("requires the signature configuration instead of allowing unsigned callbacks", async () => {
  const signature = twilio.getExpectedTwilioSignature(authToken, `${publicOrigin}${smsPath}`, sms);
  vi.stubEnv("TWILIO_AUTH_TOKEN", "");
  expect((await submit(smsPath, sms, signature)).status).toBe(503);
  expect(logSMSMessage).not.toHaveBeenCalled();
});

it("requires a Twilio signature for the optional voice callback too", async () => {
  const path = "/webhooks/twilio/call";
  const body = { CallSid: "CA-test" };
  expect((await submit(path, body)).status).toBe(403);

  const signature = twilio.getExpectedTwilioSignature(authToken, `${publicOrigin}${path}`, body);
  const response = await submit(path, body, signature);
  expect(response.status).toBe(200);
  expect(await response.text()).toContain("Thank you for calling Marte Luxury Car Service.");
});
