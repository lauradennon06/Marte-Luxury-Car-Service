import { once } from "node:events";
import twilio from "twilio";
import { afterEach, expect, it, vi } from "vitest";

const query = vi.fn();
vi.mock("#db/client", () => ({ default: { query } }));
const host = "ep-sparkling-darkness-bm2x8qhb-pooler.c-18.us-east-1.aws.neon.tech";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.resetModules();
  vi.clearAllMocks();
});

it("reports only activation verdicts and identifies the failed hosted check", async () => {
  const info = vi.spyOn(console, "info").mockImplementation(() => {});
  for (const [key, value] of Object.entries({
    DATABASE_URL: `postgresql://fixture:private@${host}/neondb`,
    APP_ENV: "staging", SQUARE_ENV: "sandbox", STAGING_SQUARE_MODE: "sandbox_cards",
    VERCEL: "1", VERCEL_ENV: "production", VERCEL_GIT_COMMIT_REF: "staging",
    VERCEL_PROJECT_PRODUCTION_URL: "unexpected.invalid",
    SQUARE_SANDBOX_APPLICATION_ID: "sandbox-sq0idb-fixture",
    SQUARE_SANDBOX_LOCATION_ID: "LOCATION", SQUARE_SANDBOX_ACCESS_TOKEN: "private",
    JWT_SECRET: "private", SQUARE_APPLICATION_ID: "", SQUARE_LOCATION_ID: "", SQUARE_ACCESS_TOKEN: "",
  })) vi.stubEnv(key, value);
  expect((await import("#utils/staging")).sandboxCards).toBe(false);
  expect(info).toHaveBeenCalledTimes(1);
  const [label, report] = info.mock.calls[0];
  expect(label).toBe("[staging] Square Sandbox activation");
  expect(Object.values(report).every(value => ["PASS", "FAIL"].includes(value))).toBe(true);
  expect(Object.keys(report).filter(key => report[key] === "FAIL").sort()).toEqual(
    ["VERCEL_PROJECT_PRODUCTION_URL", "sandboxCards", "vercelGate"],
  );
  expect(JSON.stringify(info.mock.calls)).not.toMatch(/private|fixture|unexpected\.invalid|postgresql:/);
});

it("does not log Sandbox diagnostics outside staging", async () => {
  const info = vi.spyOn(console, "info").mockImplementation(() => {});
  vi.stubEnv("APP_ENV", "production");
  vi.stubEnv("STAGING_SQUARE_MODE", "");
  vi.stubEnv("VERCEL_GIT_COMMIT_REF", "main");
  vi.stubEnv("VERCEL_PROJECT_PRODUCTION_URL", "other.invalid");
  vi.stubEnv("DATABASE_URL", "postgresql://other.invalid/test");
  expect((await import("#utils/staging")).sandboxCards).toBe(false);
  expect(info).not.toHaveBeenCalled();
});

it.each(["other.example", `${host}/test?host=other.example`])(
  "rejects an unexpected staging destination: %s",
  async destination => {
    vi.stubEnv("APP_ENV", "staging");
    vi.stubEnv("DATABASE_URL", `postgresql://${destination}`);
    await expect(import("#utils/staging")).rejects.toThrow("staging database");
  },
);

it("blocks live providers and TwiML replies even with provider settings present", async () => {
  vi.stubEnv("DATABASE_URL", `postgresql://${host}/test`);
  vi.stubEnv("SQUARE_ENV", "production");
  vi.stubEnv("SQUARE_ACCESS_TOKEN", "test");
  for (const key of ["ACCOUNT_SID", "API_KEY_SID", "API_KEY_SECRET", "PHONE_NUMBER", "AUTH_TOKEN"]) {
    vi.stubEnv(`TWILIO_${key}`, "test");
  }
  const origin = "https://api.example.test";
  vi.stubEnv("TWILIO_WEBHOOK_BASE_URL", origin);
  const request = globalThis.fetch;
  const provider = vi.fn();
  vi.stubGlobal("fetch", provider);
  const { default: app } = await import("#app");
  const { getWebPaymentsConfig } = await import("#utils/square");
  const { sendRideCompletionSMS } = await import("#utils/sms");
  expect(getWebPaymentsConfig().environment).toBe("sandbox");
  await expect(sendRideCompletionSMS("+12025550101", {})).rejects.toThrow("disabled");
  expect(provider).not.toHaveBeenCalled();

  const server = app.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const local = `http://127.0.0.1:${server.address().port}`;
    expect((await request(`${local}/payments/save-card`, { method: "POST" })).status).toBe(503);
    const path = "/webhooks/twilio/sms";
    const sms = { From: "+12025550101", Body: "CONFIRM", MessageSid: "SM-test" };
    const signature = twilio.getExpectedTwilioSignature("test", origin + path, sms);
    const response = await request(local + path, {
      method: "POST",
      headers: { "X-Twilio-Signature": signature },
      body: new URLSearchParams(sms),
    });
    expect(await response.text()).toBe("<Response/>");
    expect(query).not.toHaveBeenCalled();
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
