import { once } from "node:events";
import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const query = vi.fn();
vi.mock("#db/client", () => ({ default: { query, mutateRide: (_id, ...args) => query(...args) } }));
vi.mock("#middleware/getUserFromToken", () => ({
  default(req, res, next) {
    if (req.get("test-role")) req.user = { id: 1, role: req.get("test-role") };
    next();
  },
}));

const request = globalThis.fetch;
const provider = vi.fn();
const quotePath = "/rides/42/send-price";
const outbox = "/staging/outbox";
const dayBefore = "/rides/42/day-before-confirmation";
const quote = { total_cost: "125.00", quote_version: 0 };
const base = { id: 42, status: "pending", quote_version: 0, sms_consent_at: new Date(),
  phone_number: "+12025550101", pickup_date: "2099-11-10", pickup_time: "12:00",
  pickup_location: "Station", dropoff_location: "Airport", num_passengers: 2,
  first_name: "Test", last_name: "Rider" };
const saved = { ...base, quote_version: 1, status: "price_pending", total_cost: "125.00", quoted_at: new Date() };
let server;

async function start(staging = true) {
  vi.stubEnv("DATABASE_URL", staging
    ? "postgresql://ep-sparkling-darkness-bm2x8qhb-pooler.c-18.us-east-1.aws.neon.tech/test"
    : "postgresql://mock.invalid/test");
  vi.stubEnv("APP_ENV", staging ? "staging" : "production");
  vi.stubEnv("VERCEL_GIT_COMMIT_REF", staging ? "staging" : "main");
  vi.stubEnv("VERCEL_PROJECT_PRODUCTION_URL", "mock.invalid");
  vi.stubEnv("FRONTEND_URL", "https://wrong.example");
  vi.stubEnv("JWT_SECRET", randomBytes(32).toString("hex"));
  const { default: app } = await import("#app");
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
}

function send(path, body, role = "admin") {
  return request(`http://127.0.0.1:${server.address().port}${path}`, {
    method: path === quotePath ? "PATCH" : body ? "POST" : "GET",
    headers: { "test-role": role, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function rows(...records) {
  query.mockResolvedValueOnce({ rows: records, rowCount: records.length });
}

beforeEach(() => {
  vi.stubGlobal("fetch", provider);
  query.mockReset().mockRejectedValue(new Error("Unexpected database call"));
});
afterEach(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
  server = null;
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.resetModules();
  expect(provider).not.toHaveBeenCalled();
});

it("rejects unauthorized quote, day-before and outbox operations before touching storage", async () => {
  await start();
  for (const [role, status] of [["", 401], ["user", 403]]) {
    for (const [path, body] of [[quotePath, quote], [dayBefore, {}], [outbox], [`${outbox}/42/1/open`, {}],
      [`${outbox}/42/1/retry`, {}], [`${outbox}/preview`, {}]]) {
      expect((await send(path, body, role)).status).toBe(status);
    }
  }
  expect(query).not.toHaveBeenCalled();
});

it("simulates the day-before itinerary with booking consent and no phone preference, without SMS", async () => {
  await start();
  rows({ ...saved, status: "approved" });
  rows({ id: 101 });
  const response = await send(dayBefore, {
    driverName: " Test Driver ", driverPhone: "202-555-0101", vehicleType: "Sedan", plateNumber: "TEST42",
  });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ success: true, delivery: "simulated" });
  const [sql, args] = query.mock.calls[1];
  expect(sql).toContain("INSERT INTO sms_messages");
  expect(sql).toContain("'simulated'");
  expect(args).toEqual([42, base.phone_number, "day_before_confirmation", expect.any(String), null, base.phone_number]);
  for (const line of ["From: Station", "To: Airport", "Quoted fare: $125.00", "Driver: Test Driver",
    "Driver phone: 202-555-0101", "Vehicle type: Sedan", "License plate: TEST42"]) {
    expect(args[3]).toContain(line);
  }
  expect(provider).not.toHaveBeenCalled();
});

it.each([{ sms_consent_at: null }, { sms_disabled: true }, { status: "cancelled" }])(
  "blocks ineligible staging day-before requests before insertion: %o", async change => {
    await start();
    rows({ ...saved, status: "approved", ...change });
    expect((await send(dayBefore, {})).status).toBe(409);
    expect(query).toHaveBeenCalledTimes(1);
  },
);

it("does not report a simulation when a current opt-out prevents insertion", async () => {
  await start();
  rows({ ...saved, status: "approved" });
  rows();
  const response = await send(dayBefore, {});
  expect(response.status).toBe(409);
  expect(await response.json()).not.toHaveProperty("delivery");
  const [sql] = query.mock.calls[1];
  expect(sql).toContain("SELECT opted_in FROM sms_opt_status");
  expect(sql).toContain("IS NOT FALSE");
  expect(sql).toContain("status = 'approved'");
});

it("does not mount any outbox endpoint outside staging, even for admins", async () => {
  await start(false);
  expect((await send(outbox)).status).toBe(404);
  for (const path of ["42/1/open", "42/1/retry", "preview"]) {
    expect((await send(`${outbox}/${path}`, {})).status).toBe(404);
  }
  expect(query).not.toHaveBeenCalled();
});

it("rejects invalid prices, missing consent, opt-outs and ineligible rides without writes", async () => {
  await start();
  for (const total_cost of [0, -10, "1.001", "125x", "100000000", null, true]) {
    expect((await send(quotePath, { ...quote, total_cost })).status).toBe(400);
  }
  for (const change of [{ sms_consent_at: null }, { sms_disabled: true }, { status: "approved" }, { square_card_id: "saved" }]) {
    rows({ ...base, ...change });
    expect([400, 409]).toContain((await send(quotePath, quote)).status);
  }
  rows(base); rows({ opted_in: false });
  expect((await send(quotePath, quote)).status).toBe(409);
  expect(query.mock.calls.every(([sql]) => /^\s*SELECT/.test(sql))).toBe(true);
});

it("only records explicit customer consent and returns public trip fields", async () => {
  await start();
  const body = { ...base, submission_id: randomUUID(), sms_consent_at: "forged" };
  for (const sms_consent of [undefined, false, "true"]) {
    expect((await send("/rides", { ...body, sms_consent }, "")).status).toBe(409);
  }
  expect(query).not.toHaveBeenCalled();
  rows(); rows({ ...base, user_id: 1, square_customer_id: "hidden" }); rows({ id: 3 });
  const result = await send("/rides", { ...body, sms_consent: true }, "");
  expect(result.status).toBe(201);
  expect(query.mock.calls[1][1].at(-1)).toBe(true);
  const { data } = await result.json();
  for (const key of ["user_id", "square_customer_id", "sms_consent_at", "phone_number"]) {
    expect(data).not.toHaveProperty(key);
  }
});

it("saves amount, status and version in one guarded write before simulating", async () => {
  await start();
  rows(base); rows(); rows(saved); rows({ id: 5 });
  const response = await send(quotePath, quote);
  expect(await response.json()).toMatchObject({ quoteSaved: true, delivery: "simulated", quoteSent: false });
  const writes = query.mock.calls.filter(([sql]) => /UPDATE rides/.test(sql));
  expect(writes).toHaveLength(1);
  expect(writes[0][0]).toMatch(/total_cost = \$1.*status = 'price_pending'[\s\S]*quote_version = quote_version \+ 1[\s\S]*WHERE id = \$2 AND quote_version = \$3/);
  expect(query.mock.calls[3][1][3]).not.toContain("/save-card");
});

it("does not deliver after a failed write or a concurrent version change", async () => {
  await start();
  rows(base); rows(); query.mockRejectedValueOnce(new Error("storage failed"));
  expect((await send(quotePath, quote)).status).toBe(500);
  rows(base); rows(); rows();
  expect((await send(quotePath, quote)).status).toBe(409);
  expect(query.mock.calls.some(([sql]) => sql.includes("INSERT"))).toBe(false);
});

it("returns saved state on delivery failure and retries only the current simulation", async () => {
  await start();
  rows(base); rows(); rows(saved); query.mockRejectedValueOnce(new Error("outbox unavailable"));
  const result = await send(quotePath, quote);
  expect(result.status).toBe(200);
  expect(await result.json()).toMatchObject({ delivery: "failed", quoteSaved: true, data: { quote_version: 1 } });
  rows(saved); rows(); rows({ id: 1 });
  expect((await send(`${outbox}/42/1/retry`, {})).status).toBe(200);
  rows(saved); rows(); rows(); rows({ present: true });
  expect((await send(`${outbox}/42/1/retry`, {})).status).toBe(200);
  rows(saved); rows();
  expect((await send(quotePath, quote)).status).toBe(409);
  rows(saved); rows();
  expect(await (await send(quotePath, { ...quote, quote_version: 1 })).json()).toMatchObject({ delivery: "unchanged" });
  expect(query.mock.calls.filter(([sql]) => sql.includes("UPDATE rides"))).toHaveLength(1);
});

it("pins the preview origin, honors original expiration and rejects superseded same-price links", async () => {
  await start();
  rows(saved); rows(); rows({ present: true });
  const result = await send(`${outbox}/42/1/open`, {});
  expect(result.headers.get("cache-control")).toBe("no-store");
  const url = new URL((await result.json()).url);
  expect(url.origin).toBe("https://marte-luxury-frontend-staging.vercel.app");
  expect(url.pathname).toBe("/save-card");
  const token = url.hash.slice(1);
  rows(saved); rows();
  expect((await send(`${outbox}/preview`, { token })).status).toBe(200);
  rows({ ...saved, quote_version: 3 });
  expect((await send(`${outbox}/preview`, { token })).status).toBe(409);
  rows({ ...saved, quoted_at: new Date(0) });
  expect((await send(`${outbox}/42/1/open`, {})).status).toBe(409);
  const { createCardLinkToken } = await import("#utils/cardLink");
  const expired = createCardLinkToken({ ...saved, quoted_at: new Date("2020-01-01") }, saved.total_cost);
  expect((await send(`${outbox}/preview`, { token: expired })).status).toBe(400);
});
