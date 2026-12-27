import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { request } from "node:http";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const applicationId = "sq0idp-fixture";
const host = "api.example.invalid";
const origin = "https://rides.example.invalid";
const fixture = {
  APP_ENV: "production", NODE_ENV: "production", VERCEL: "1", VERCEL_ENV: "production",
  VERCEL_GIT_COMMIT_REF: "main", VERCEL_PROJECT_PRODUCTION_URL: host, PRODUCTION_PROJECT_HOST: host,
  FRONTEND_URL: origin, CORS_ORIGIN: origin, BACKEND_URL: `https://${host}`,
  DATABASE_URL: "postgresql://ep-tiny-moon-bm1e3r19-pooler.c-18.us-east-1.aws.neon.tech/neondb",
  JWT_SECRET: randomUUID(), PRODUCTION_CARDS_ENABLED: "true", SQUARE_ENV: "production",
  SQUARE_APPLICATION_ID: applicationId, SQUARE_LOCATION_ID: "LOCATION", SQUARE_ACCESS_TOKEN: randomUUID(),
  TWILIO_ACCOUNT_SID: "fixture", TWILIO_API_KEY_SECRET: "fixture", TWILIO_API_KEY_SID: "fixture",
  TWILIO_PHONE_NUMBER: "+12025550100", ADMIN_PHONE_NUMBER: "+12025550101",
};
function configure(changes = {}) {
  for (const [name, value] of Object.entries({ ...fixture, ...changes })) vi.stubEnv(name, value);
}

const square = {
  oAuthApi: { retrieveTokenStatus: async () => ({ result: { merchantId: "merchant", clientId: applicationId } }) },
  locationsApi: { retrieveLocation: async () => ({ result: {
    location: { id: "LOCATION", merchantId: "merchant", status: "ACTIVE" },
  } }) },
  customersApi: {
    createCustomer: vi.fn(async ({ referenceId }) => ({ result: { customer: { id: "customer", referenceId } } })),
    searchCustomers: vi.fn(),
  },
  cardsApi: {
    createCard: vi.fn(async ({ card }) => ({ result: { card: stored(card.referenceId) } })),
    listCards: vi.fn(),
  },
};
function stored(referenceId) {
  return { enabled: true, customerId: "customer", id: "stored", referenceId, cardBrand: "VISA", last4: "1234" };
}
const limit = vi.fn(async () => ({ rateLimited: false }));
vi.mock("@vercel/firewall", () => ({ checkRateLimit: limit }));
vi.mock("square", () => ({
  Environment: { Sandbox: "sandbox", Production: "production" },
  Client: class {
    constructor(config) {
      expect(config.environment).toBe("production");
      expect(config.bearerAuthCredentials.accessToken).toBe(fixture.SQUARE_ACCESS_TOKEN);
      return square;
    }
  },
}));

describe("production activation", () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.resetModules(); });
  it.each([
    ["APP_ENV", ""], ["PRODUCTION_CARDS_ENABLED", ""], ["VERCEL_ENV", "preview"],
    ["VERCEL_PROJECT_PRODUCTION_URL", "other.invalid"], ["SQUARE_ENV", "sandbox"],
    ["SQUARE_SANDBOX_ACCESS_TOKEN", "conflict"], ["SQUARE_APPLICATION_ID", "sandbox-sq0idb-example"],
    ["FRONTEND_URL", "https://marte-luxury-frontend-staging.vercel.app"],
    ["DATABASE_URL", `${fixture.DATABASE_URL}?host=other.invalid`], ["JWT_SECRET", ""],
  ])("refuses inconsistent %s", async (key, value) => {
    configure({ [key]: value });
    expect((await import("#utils/staging")).cardsEnabled).toBe(false);
    expect(await (await import("#utils/square")).verifiedSquare()).toBeNull();
  });
  it("rejects a production deployment pointed at staging", async () => {
    configure({ DATABASE_URL: "postgresql://ep-sparkling-darkness-bm2x8qhb-pooler.c-18.us-east-1.aws.neon.tech/neondb" });
    await expect(import("#utils/staging")).rejects.toThrow("Startup cancelled");
  });
});

// The application sees a production-shaped configuration, but pg can only use
// the private test socket. No application URL is passed to a real driver.
let cluster, db, server, admin;
vi.mock("pg", async importOriginal => {
  const { default: pg } = await importOriginal();
  return { default: { Pool: class extends pg.Pool {
    constructor() {
      if (!cluster?.host.startsWith("/")) throw Error("Missing isolated test socket");
      super({ host: cluster.host, port: 5432, database: "neondb", user: "tester", ssl: false });
    }
  } } };
});
const sms = vi.fn(async () => Response.json({ sid: "mock" }));
function send(path, body, auth = false, method = body ? "POST" : "GET") {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: server.address().port, path, method,
      headers: { host, "x-real-ip": "192.0.2.1", "Content-Type": "application/json",
        ...(auth ? { Authorization: `Bearer ${admin}` } : {}) },
    }, res => {
      let text = "";
      res.on("data", chunk => { text += chunk; });
      res.on("end", () => resolve({ status: res.statusCode,
        body: res.headers["content-type"]?.includes("application/json") ? JSON.parse(text) : null }));
    });
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });
}

async function quote(phone, invoice = {}) {
  const created = await send("/rides", {
    submission_id: randomUUID(),
    first_name: "Test", last_name: "Rider", phone_number: phone, pickup_date: "2099-10-01",
    pickup_time: "10:30", pickup_location: "Station", dropoff_location: "Airport",
    num_passengers: 1, sms_consent: true, invoice_delivery: "text", ...invoice,
  });
  expect(created.status).toBe(201);
  return quoteRide(created.body.data.id, "125.00");
}

async function quoteRide(id, amount) {
  const result = await send(`/rides/${id}/send-price`, { total_cost: amount, quote_version: 0 }, true, "PATCH");
  expect(result.body.delivery).toBe("accepted");
  const message = new URLSearchParams(sms.mock.calls.at(-1)[1].body).get("Body");
  const token = message.split(`${origin}/save-card#customer=`)[1]?.split(/\s/)[0];
  expect(Boolean(token)).toBe(true);
  return { id, payload: { token, sourceId: `cnon:${randomUUID()}`, consent: true,
    quoteAccepted: true, authorizationVersion: "production-v1" } };
}

describe.runIf(process.env.TEST_LOCAL_POSTGRES === "1")("production checkout on disposable PostgreSQL", () => {
  beforeAll(async () => {
    configure();
    vi.stubGlobal("fetch", sms);
    const { startTestCluster } = await import("#db/testCluster");
    cluster = startTestCluster();
    const { default: pg } = await vi.importActual("pg");
    const root = new pg.Client({ host: cluster.host, port: 5432, database: "postgres", user: "tester", ssl: false });
    await root.connect();
    try {
      await root.query("CREATE DATABASE neondb");
    } finally {
      await root.end();
    }
    const setup = new pg.Client({ host: cluster.host, port: 5432, database: "neondb", user: "tester", ssl: false });
    await setup.connect();
    try {
      await setup.query(readFileSync("db/production-init.sql", "utf8"));
    } finally {
      await setup.end();
    }
    db = (await import("#db/client")).default;
    await db.query(`INSERT INTO users(username,email,password,phone_number,role)
      VALUES ('tester','test@example.invalid','not-a-login','test','admin')`);
    admin = (await import("#utils/jwt")).createToken({ id: 1 });
    server = (await import("#app")).default.listen(0, "127.0.0.1");
    await once(server, "listening");
  }, 30000);
  afterAll(async () => {
    if (server) await new Promise(resolve => server.close(resolve));
    await db?.end();
    cluster?.stop();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("rejects legacy and unauthorized requests and accepts one concurrent submission", async () => {
    const { id, payload } = await quote("2025550102", { invoice_delivery: "email", invoice_email: "invoice@example.invalid" });
    expect((await send("/payments/card-session/legacy")).status).toBe(404);
    expect((await send("/staging/outbox", undefined, true)).status).toBe(404);
    expect((await send("/payments/acceptance")).status).toBe(401);
    expect((await send("/payments/save-card", { ...payload, authorizationVersion: "sandbox-v1" })).status).toBe(400);
    expect((await send("/payments/save-card", { ...payload, quoteAccepted: false })).status).toBe(400);
    limit.mockResolvedValueOnce({ error: "not-found" });
    expect((await send("/payments/save-card", payload)).status).toBe(503);
    expect(square.customersApi.createCustomer).not.toHaveBeenCalled();
    const session = await send("/payments/card-session", { token: payload.token });
    expect(session.body.data.square.environment).toBe("production");
    expect(session.body.data.ride).not.toHaveProperty("invoice_email");
    const responses = await Promise.all([send("/payments/save-card", payload), send("/payments/save-card", payload)]);
    expect(responses.map(r => r.status).sort()).toEqual([200, 409]);
    expect(limit.mock.calls.every(([rule]) => rule === "production-cards")).toBe(true);
    const { rows: [operation] } = await db.query("SELECT * FROM card_acceptance WHERE ride_id=$1", [id]);
    expect(operation).toMatchObject({ state: "completed", authorization_version: "production-v1" });
    expect(square.customersApi.createCustomer).toHaveBeenCalledExactlyOnceWith({
      givenName: "Test", familyName: "Rider", phoneNumber: "+12025550102", emailAddress: "invoice@example.invalid",
      referenceId: operation.id, idempotencyKey: operation.customer_idempotency_key,
    });
    expect(square.cardsApi.createCard).toHaveBeenCalledTimes(1);
    const { rows: [ride] } = await db.query("SELECT * FROM rides WHERE id=$1", [id]);
    expect(ride).toMatchObject({ status: "customer_confirmed", paid_status: "unpaid", total_cost: "125.00",
      invoice_delivery: "email", invoice_email: "invoice@example.invalid", square_customer_id: "customer" });
    expect((await send(`/rides/${id}/status`, { status: "approved" }, true, "PATCH")).status).toBe(200);
    expect((await send(`/rides/${id}/status`, { status: "completed" }, true, "PATCH")).status).toBe(409);
    expect((await db.query("SELECT 1 FROM sms_messages WHERE status='simulated'")).rowCount).toBe(0);
  });

  it("recovers a lost customer response and a lost card response without replaying either write", async () => {
    const { id, payload } = await quote("2025550103", { email: "rider@example.invalid" });
    square.customersApi.createCustomer.mockRejectedValueOnce(Error("interrupted"));
    expect((await send("/payments/save-card", payload)).status).toBe(202);
    const pending = async () => (await send("/payments/acceptance", undefined, true)).body.pending[0];
    const first = await pending();
    expect((await send(`/rides/${id}/status`, { status: "cancelled" }, true, "PATCH")).status).toBe(409);
    square.customersApi.searchCustomers.mockResolvedValueOnce({ result: { customers: [{ id: "customer", referenceId: first.id }] } });
    expect((await send(`/payments/acceptance/${first.id}/reconcile`, { closeBeforeCard: true }, true)).status).toBe(200);
    square.cardsApi.createCard.mockRejectedValueOnce(Error("interrupted"));
    expect((await send("/payments/save-card", payload)).status).toBe(202);
    const second = await pending();
    square.cardsApi.listCards.mockResolvedValueOnce({ result: { cards: [stored(second.id)] } });
    const recovery = `/payments/acceptance/${second.id}/reconcile`;
    const notifications = sms.mock.calls.length;
    expect((await send(recovery, {}, true)).status).toBe(200);
    expect((await send(recovery, {}, true)).status).toBe(409);
    expect((await send("/payments/card-result", { token: payload.token })).body.state).toBe("completed");
    expect(sms).toHaveBeenCalledTimes(notifications + 1);
    expect((await db.query("SELECT invoice_delivery FROM rides WHERE id=$1", [id])).rows[0].invoice_delivery).toBe("text");
    expect(square.customersApi.createCustomer.mock.calls.filter(([p]) => p.phoneNumber === "+12025550103")).toHaveLength(1);
    expect(square.cardsApi.createCard.mock.calls.filter(([p]) => p.card.referenceId === second.id)).toHaveLength(1);
  });

  it("sends a scheduled quote only once when the administrator retries", async () => {
    const body = {
      submission_id: randomUUID(), first_name: "Test", last_name: "Rider", phone_number: "2025550105",
      pickup_date: "2099-10-01", pickup_time: "11:00", pickup_location: "Station", dropoff_location: "Airport",
      num_passengers: 1, sms_consent: true, total_cost: "120.00",
    };
    const before = sms.mock.calls.length;
    const schedule = () => send("/rides/schedule", body, true);
    const [a, b] = await Promise.all([schedule(), schedule()]);
    expect([a.status, b.status].sort()).toEqual([200, 201]);
    expect(a.body.data.id).toBe(b.body.data.id);
    expect(sms).toHaveBeenCalledTimes(before + 1);
    const text = new URLSearchParams(sms.mock.calls.at(-1)[1].body).get("Body");
    expect(text.includes(`reply DECLINE ${a.body.data.id}`)).toBe(true);
  });

  it("deduplicates concurrent retries but independently quotes and accepts identical bookings", async () => {
    const booking = {
      first_name: "Same", last_name: "Rider", phone_number: "2025550104", email: "same@example.invalid",
      pickup_date: "2099-10-01", pickup_time: "12:00", pickup_location: "Station", dropoff_location: "Airport",
      num_passengers: 1, sms_consent: true, invoice_delivery: "text",
    };
    expect((await send("/rides", booking)).status).toBe(400);
    const first = { ...booking, submission_id: randomUUID() };
    const another = () => send("/rides", { ...booking, submission_id: randomUUID() });
    const before = sms.mock.calls.length;
    const [a, retry, b] = await Promise.all([send("/rides", first), send("/rides", first), another()]);
    expect([a.status, retry.status].sort()).toEqual([200, 201]);
    expect(b.status).toBe(201);
    const id = a.body.data.id;
    const other = b.body.data.id;
    expect(retry.body.data.id).toBe(id);
    expect(other).not.toBe(id);
    expect((await send("/rides", { ...first, pickup_time: "13:00" })).status).toBe(409);
    expect(sms).toHaveBeenCalledTimes(before + 4);
    const left = await quoteRide(id, "130.00");
    const right = await quoteRide(other, "145.00");
    expect(left.payload.token === right.payload.token).toBe(false);
    expect((await another()).status).toBe(201);
    const { getUnconfirmedRideIdsByPhone } = await import("#db/queries/rides");
    const phone = "+12025550104";
    expect(await getUnconfirmedRideIdsByPhone(phone)).toEqual(expect.arrayContaining([id, other]));
    for (const [index, request] of [right, left].entries()) {
      const customerId = `customer-${index}`;
      square.customersApi.createCustomer.mockImplementationOnce(async ({ referenceId }) =>
        ({ result: { customer: { id: customerId, referenceId } } }));
      square.cardsApi.createCard.mockImplementationOnce(async ({ card }) =>
        ({ result: { card: { ...stored(card.referenceId), customerId: card.customerId, id: `card-${index}` } } }));
      const response = await send("/payments/save-card", request.payload);
      expect(response.body).toEqual({ state: "completed", amount: index ? "130.00" : "145.00" });
      if (!index) {
        const pending = await send("/payments/card-result", { token: left.payload.token });
        expect(pending.body.state).toBe("unconfirmed");
        expect(await getUnconfirmedRideIdsByPhone(phone)).not.toContain(other);
        expect((await another()).status).toBe(201);
      }
      const { rows } = await db.query(
        `SELECT r.status, r.square_card_id, a.square_customer_id, a.state
         FROM rides r JOIN card_acceptance a ON r.id = a.ride_id WHERE r.id = $1`, [request.id]);
      expect(rows).toEqual([{ status: "customer_confirmed", square_card_id: `card-${index}`,
        square_customer_id: customerId, state: "completed" }]);
      const history = await db.query("SELECT message_type, body FROM sms_messages WHERE ride_id=$1", [request.id]);
      expect(history.rows.map(row => row.message_type).sort()).toEqual(
        ["admin_card_saved", "admin_request", "quote", "ride_confirmation"]);
      expect(history.rows.some(row => row.body.includes("/save-card"))).toBe(false);
    }
  });
});
