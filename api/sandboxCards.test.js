import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const square = {
  oAuthApi: { retrieveTokenStatus: vi.fn() },
  locationsApi: { retrieveLocation: vi.fn() },
  customersApi: { createCustomer: vi.fn(), searchCustomers: vi.fn() },
  cardsApi: { createCard: vi.fn(), listCards: vi.fn() },
};
const firewall = vi.hoisted(() => vi.fn());
vi.mock("@vercel/firewall", () => ({ checkRateLimit: firewall }));
vi.mock("square", () => ({
  Environment: { Sandbox: "sandbox", Production: "production" },
  Client: class {
    constructor(options) {
      if (options.environment !== "sandbox" || !options.bearerAuthCredentials) throw Error("Unexpected Square client");
      return square;
    }
  },
}));
vi.mock("#middleware/getUserFromToken", () => ({
  default(req, res, next) {
    if (req.get("role")) req.user = { id: 1, role: req.get("role") };
    next();
  },
}));
vi.mock("pg", () => ({ default: { Pool: class {
  on() {}
  connect() { return checkout(); }
} } }));

let server, url, token, ride, op, messages, optedOut, failNotice, queued, checkedOut;
const applicationId = "sandbox-sq0idb-fixture";
const request = globalThis.fetch;
const rows = (...items) => ({ rows: items, rowCount: items.length });

// A serial, rollback-capable pool double exercises the real transaction boundaries.
async function checkout() {
  const wait = queued;
  let release;
  queued = new Promise(resolve => { release = resolve; });
  await wait;
  checkedOut = true;
  const snapshot = structuredClone({ ride, op, messages });
  return {
    async query(sql, args = []) {
      if (/^(BEGIN|COMMIT)/.test(sql)) return rows();
      if (/FROM rides/.test(sql)) return rows({ ...ride });
      if (/UPDATE rides\s+SET status =/.test(sql)) {
        if (args[0] === "completed" && ride.status !== "approved") return rows();
        ride.status = args[0];
        return rows({ ...ride });
      }
      if (/SELECT 1 FROM sms_messages/.test(sql)) return rows({ present: true });
      if (/SELECT opted_in/.test(sql) && !sql.includes("INSERT")) return rows({ opted_in: !optedOut });
      if (sql.startsWith("SELECT") && sql.includes("FROM sandbox_card_acceptance")) {
        if (!op || op.state === "failed" || (sql.startsWith("SELECT 1") && op.state === "completed")) return rows();
        return rows({ ...op, recoverable: op.state === "reconciliation_required" || op.interrupted });
      }
      if (sql.includes("INSERT INTO sandbox_card_acceptance")) {
        if (op && op.state !== "failed") return rows();
        const [id, ride_id, quote_version, quote_amount, customer_idempotency_key, card_idempotency_key] = args;
        op = { id, ride_id, quote_version, quote_amount, customer_idempotency_key, card_idempotency_key,
          state: "reserved", square_customer_id: op?.square_customer_id, card_authorized_at: new Date() };
        return rows({ ...op });
      }
      if (sql.includes("UPDATE sandbox_card_acceptance")) {
        if (sql.includes("completed_at")) op.state = "completed";
        else {
          if (op.state !== args[4] || op.id !== args[2]) return rows();
          op.state = args[0];
          if (args[1]) op.square_customer_id = args[1];
        }
        return rows({ ...op });
      }
      if (sql.includes("UPDATE rides SET square_customer_id")) {
        if (ride.quote_version !== args[6] || ride.total_cost !== args[7]) return rows();
        Object.assign(ride, { status: "customer_confirmed", square_customer_id: args[0], square_card_id: args[1] });
        return rows(ride);
      }
      if (sql.includes("INSERT INTO sms_messages")) {
        const statusMessage = ["booking_confirmed", "ride_completed"].includes(args[2]);
        if (failNotice && (sql.includes("quote_accepted") || statusMessage)) throw Error("mock rollback");
        if (optedOut && sql.includes("SELECT opted_in")) return rows();
        if (statusMessage) {
          messages.push({ type: args[2], rideId: args[0], recipient: args[1], body: args[3] });
        } else messages.push(args.at(-1));
        return rows();
      }
      throw Error("Unexpected mock query");
    },
    release(discard) {
      if (discard) ({ ride, op, messages } = snapshot);
      checkedOut = false;
      release();
    },
  };
}

const save = "/payments/save-card";
const session = "/payments/card-session";
const result = "/payments/card-result";
const outbox = "/staging/outbox";
const customerLink = `${outbox}/2/9/customer-link`;
const recovery = () => `${outbox}/acceptance/${op.id}/reconcile`;
const submit = () => ({ token, sourceId: `cnon:${randomUUID()}`, consent: true, quoteAccepted: true, authorizationVersion: "sandbox-v1" });
function send(path, body, role = "", method = "POST") {
  return request(url + path, { method, headers: { role, "Content-Type": "application/json" }, body: JSON.stringify(body) });
}
function storedCard() {
  return { enabled: true, customerId: "customer", id: "stored", referenceId: op.id, cardBrand: "VISA", last4: "1234" };
}
async function start() {
  const { default: app } = await import("#app");
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  url = `http://127.0.0.1:${server.address().port}`;
  const { customerLink } = await import("#utils/cardLink");
  token = customerLink(ride).split("#customer=")[1];
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("fetch", vi.fn(() => { throw Error("Provider network disabled"); }));
  for (const [key, value] of Object.entries({
    DATABASE_URL: "postgresql://ep-sparkling-darkness-bm2x8qhb-pooler.c-18.us-east-1.aws.neon.tech/neondb",
    JWT_SECRET: randomUUID(), APP_ENV: "staging", STAGING_SQUARE_MODE: "sandbox_cards", SQUARE_ENV: "sandbox",
    SQUARE_SANDBOX_APPLICATION_ID: applicationId, SQUARE_SANDBOX_LOCATION_ID: "LOCATION",
    SQUARE_SANDBOX_ACCESS_TOKEN: randomUUID(),
  })) vi.stubEnv(key, value);
  queued = Promise.resolve();
  op = null;
  checkedOut = optedOut = failNotice = false;
  messages = [];
  ride = { id: 2, user_id: 1, total_cost: "175.00", quote_version: 9, quoted_at: new Date(),
    status: "price_pending", paid_status: "unpaid", sms_consent_at: new Date(),
    phone_number: "202-555-0102", notes: "private", pickup_location: "Example" };
  square.oAuthApi.retrieveTokenStatus.mockResolvedValue({ result: { merchantId: "merchant", clientId: applicationId } });
  square.locationsApi.retrieveLocation.mockResolvedValue({ result: { location: { id: "LOCATION", merchantId: "merchant", status: "ACTIVE" } } });
  square.customersApi.createCustomer.mockImplementation(async ({ referenceId }) => {
    expect(checkedOut).toBe(false);
    return { result: { customer: { id: "customer", referenceId } } };
  });
  square.cardsApi.createCard.mockImplementation(async () => {
    expect(checkedOut).toBe(false);
    return { result: { card: storedCard() } };
  });
  square.cardsApi.listCards.mockImplementation(async () => ({ result: { cards: [storedCard()] } }));
  square.customersApi.searchCustomers.mockImplementation(async () => ({
    result: { customers: [{ id: "customer", referenceId: op.id }] },
  }));
});
afterEach(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
  server = null;
  expect(globalThis.fetch).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.resetModules();
});

it.each([
  ["APP_ENV", ""], ["SQUARE_ENV", "production"], ["STAGING_SQUARE_MODE", ""],
  ["STAGING_SQUARE_MODE", "other"], ["SQUARE_SANDBOX_APPLICATION_ID", "sq0idp-live"],
  ["SQUARE_SANDBOX_LOCATION_ID", ""], ["SQUARE_SANDBOX_ACCESS_TOKEN", ""],
  ["SQUARE_ACCESS_TOKEN", "conflicting"], ["VERCEL", "1"],
])("fails closed for inconsistent %s", async (name, value) => {
  vi.stubEnv(name, value);
  await start();
  expect((await send(save, submit())).status).toBe(503);
  expect(square.oAuthApi.retrieveTokenStatus).not.toHaveBeenCalled();
});

it("limits invalid links across hosted card routes and fails closed without a rule", async () => {
  vi.stubEnv("VERCEL", "1");
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("VERCEL_ENV", "production");
  vi.stubEnv("VERCEL_GIT_COMMIT_REF", "staging");
  vi.stubEnv("VERCEL_PROJECT_PRODUCTION_URL", "marte-backend-staging.vercel.app");
  await start();
  firewall.mockResolvedValue({ rateLimited: true });
  const post = path => import("node:http").then(({ request }) => new Promise((resolve, reject) => {
    const req = request(url + path, { method: "POST", headers: {
      host: "marte-backend-staging.vercel.app", "x-real-ip": "192.0.2.1",
    } }, res => { res.resume(); resolve(res.statusCode); });
    req.on("error", reject);
    req.end();
  }));
  for (const path of [session, save, result]) expect(await post(path)).toBe(429);
  firewall.mockResolvedValueOnce({ error: "not-found", rateLimited: false });
  expect(await post(save)).toBe(503);
  firewall.mockResolvedValueOnce({ rateLimited: false });
  expect(await post(session)).toBe(400);
});

it("blocks wrong application, location or invalid Sandbox token before reservation", async () => {
  await start();
  square.oAuthApi.retrieveTokenStatus.mockRejectedValueOnce(Error("invalid")).mockResolvedValueOnce({ result: { clientId: "other" } });
  square.locationsApi.retrieveLocation.mockResolvedValueOnce({ result: { location: { id: "other" } } });
  for (let i = 0; i < 3; i++) expect((await send(save, submit())).status).toBe(503);
  expect(op).toBeNull();
});

it("keeps preview and customer purposes separate, retains original expiry and rejects changed quotes", async () => {
  await start();
  const { createCardLinkToken, verifyCustomerLink, customerLink: issue } = await import("#utils/cardLink");
  expect((await send(customerLink, {})).status).toBe(401);
  expect((await send(customerLink, {}, "user")).status).toBe(403);
  const issued = await (await send(customerLink, {}, "admin")).json();
  expect(issued.url.startsWith("https://marte-luxury-frontend-staging.vercel.app/save-card#customer=")).toBe(true);
  expect(verifyCustomerLink(issued.url.split("=")[1]).exp).toBe(Math.floor(ride.quoted_at.getTime()/1000) + 604800);
  for (const bad of ["invalid", createCardLinkToken(ride, ride.total_cost)]) {
    expect((await send(save, { ...submit(), token: bad })).status).toBe(400);
  }
  expect((await send(`${outbox}/preview`, { token }, "admin")).status).toBe(400);
  const expired = issue({ ...ride, quoted_at: new Date(Date.now() - 604799000) }).split("=")[1];
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now + 2000);
  expect((await send(session, { token: expired })).status).toBe(400);
  clock.mockRestore();
  for (const changes of [{ quote_version: 11 }, { total_cost: "125.00" }, { status: "cancelled" },
    { square_card_id: "existing" }, { paid_status: "paid" }, { quoted_at: new Date(0) }]) {
    const original = ride;
    ride = { ...ride, ...changes };
    expect((await send(save, submit())).status).toBe(409);
    ride = original;
  }
  expect(square.oAuthApi.retrieveTokenStatus).not.toHaveBeenCalled();
});

it("requires both authorizations and blocks other provider routes", async () => {
  await start();
  for (const fields of [{ quoteAccepted: false }, { consent: "true" }, { consent: undefined },
    { authorizationVersion: "old" }, { sourceId: "" }]) {
    expect((await send(save, { ...submit(), ...fields })).status).toBe(400);
  }
  for (const path of ["charge", "refund", "invoices", "card-session/legacy"]) {
    expect((await send(`/payments/${path}`, {})).status).toBe(503);
  }
  expect((await send("/rides/2/status", { status: "customer_confirmed" }, "admin", "PATCH")).status).toBe(409);
  expect(op).toBeNull();
});

it("confirms once, stays unpaid, hides references and returns a read-only interrupted result", async () => {
  await start();
  const summary = await (await send(session, { token })).json();
  expect(summary.data.ride).toEqual({ total_cost: "175.00", pickup_location: "Example" });
  expect(Object.keys(summary.data.square).sort()).toEqual(["applicationId", "environment", "locationId"]);
  const input = submit();
  expect(await (await send(save, input)).json()).toEqual({ state: "completed", amount: "175.00" });
  expect(ride).toMatchObject({ status: "customer_confirmed", paid_status: "unpaid", square_card_id: "stored" });
  expect(messages).toHaveLength(2);
  expect(JSON.stringify([op, ride, messages]).includes(input.sourceId)).toBe(false);
  expect(square.cardsApi.createCard.mock.calls[0][0].idempotencyKey).toBe(op.card_idempotency_key);
  expect(square.customersApi.createCustomer.mock.calls[0][0].idempotencyKey).toBe(op.customer_idempotency_key);
  expect((await send(save, submit())).status).toBe(409);
  for (const path of [result, session]) {
    expect(await (await send(path, { token })).json()).toEqual({ state: "completed", amount: "175.00" });
  }
  for (const path of ["/rides", "/rides/2", "/rides/phone/2025550102"]) {
    const response = await send(path, undefined, "user", "GET");
    expect(response.status).toBe(200);
    expect(await response.text()).not.toMatch(/square_|private|card_|phone_number/);
  }
  expect(square.cardsApi.createCard).toHaveBeenCalledTimes(1);
});

const approve = () => send("/rides/2/status", { status: "approved" }, "admin", "PATCH");
const complete = (role = "admin") => send("/rides/2/status", { status: "completed" }, role, "PATCH");

it("completes once after approval, preserves manual billing details and simulates only one notice", async () => {
  await start();
  expect((await complete("")).status).toBe(401);
  expect((await complete("user")).status).toBe(403);
  expect((await send(save, submit())).status).toBe(200);
  expect((await complete()).status).toBe(409);
  expect((await approve()).status).toBe(200);
  const results = await Promise.all([complete(), complete()]);
  expect(results.map(r => r.status).sort()).toEqual([200, 409]);
  expect((await complete()).status).toBe(409);
  expect(ride).toMatchObject({ status: "completed", paid_status: "unpaid", total_cost: "175.00",
    square_customer_id: "customer", square_card_id: "stored" });
  expect(messages.filter(m => m.type === "ride_completed")).toEqual([expect.objectContaining({
    recipient: ride.phone_number, body: "Your chauffeur ride is complete. Thank you for choosing Marte Luxury Car Service!",
  })]);
  expect(square.cardsApi.createCard).toHaveBeenCalledTimes(1);
  expect(globalThis.fetch).not.toHaveBeenCalled();
});

it("rolls back completion when the simulation fails", async () => {
  await start();
  ride.status = "approved";
  ride.square_card_id = "stored";
  failNotice = true;
  expect((await complete()).status).toBe(500);
  expect(ride.status).toBe("approved");
  expect(messages).toHaveLength(0);
});

it("simulates one booking confirmation for concurrent and repeated approvals without sending SMS", async () => {
  await start();
  Object.assign(ride, { first_name: "Test", last_name: "Rider", pickup_date: "2030-01-15",
    pickup_time: "11:00", dropoff_location: "Station", num_passengers: 2 });
  expect((await send(save, submit())).status).toBe(200);
  const approvals = await Promise.all([approve(), approve(), approve()]);
  expect(approvals.map(r => r.status)).toEqual([200, 200, 200]);
  expect((await approve()).status).toBe(200);
  expect(ride).toMatchObject({ status: "approved", paid_status: "unpaid", square_card_id: "stored" });
  expect(messages).toHaveLength(3);
  expect(messages[2]).toMatchObject({ type: "booking_confirmed", rideId: ride.id, recipient: ride.phone_number });
  expect(messages[2].body).toContain("Your ride is now confirmed!");
  expect(messages[2].body).toContain("Quoted fare: $175.00");
  expect(messages[2].body).toMatch(/https:\/\/marte-luxury-frontend-staging\.vercel\.app\/terms$/);
  expect(globalThis.fetch).not.toHaveBeenCalled();
});

it.each(["missing consent", "opted out", "no texts"])("approves and completes silently for %s", async preference => {
  await start();
  ride.status = "customer_confirmed";
  ride.square_card_id = "stored";
  if (preference === "missing consent") ride.sms_consent_at = null;
  if (preference === "opted out") optedOut = true;
  if (preference === "no texts") ride.sms_disabled = true;
  expect((await approve()).status).toBe(200);
  expect(ride.status).toBe("approved");
  expect((await complete()).status).toBe(200);
  expect(ride.status).toBe("completed");
  expect(messages).toHaveLength(0);
});

it("rolls back staging approval on outbox failure and permits a single retry", async () => {
  await start();
  ride.status = "customer_confirmed";
  ride.square_card_id = "stored";
  failNotice = true;
  expect((await approve()).status).toBe(500);
  expect(ride.status).toBe("customer_confirmed");
  expect(messages).toHaveLength(0);
  failNotice = false;
  expect((await approve()).status).toBe(200);
  expect(messages).toHaveLength(1);
});

it("accepts after SMS opt-out and suppresses only the customer notification", async () => {
  await start();
  optedOut = true;
  expect((await send(customerLink, {}, "admin")).status).toBe(200);
  expect((await send(save, submit())).status).toBe(200);
  expect(messages).toHaveLength(1);
  expect(messages[0]).toContain("admin");
});

it("rejects a revision that commits between the session check and the ride lock", async () => {
  await start();
  square.locationsApi.retrieveLocation.mockImplementationOnce(async () => {
    ride.quote_version++;
    return { result: { location: { id: "LOCATION", merchantId: "merchant", status: "ACTIVE" } } };
  });
  expect((await send(save, submit())).status).toBe(409);
  expect(square.customersApi.createCustomer).not.toHaveBeenCalled();
  expect(op).toBeNull();
});

it("locks uncertain customer creation until a unique match and reuses it", async () => {
  await start();
  square.customersApi.createCustomer.mockRejectedValueOnce(Error("private"));
  const response = await send(save, submit());
  expect(response.status).toBe(202);
  expect(await response.text()).not.toContain("private");
  expect(op.state).toBe("reconciliation_required");
  expect(square.cardsApi.createCard).not.toHaveBeenCalled();
  expect((await send(save, submit())).status).toBe(409);
  square.customersApi.searchCustomers.mockResolvedValueOnce({ result: { customers: [] } });
  expect((await send(recovery(), { closeBeforeCard: true }, "admin")).status).toBe(409);
  expect((await send(recovery(), { closeBeforeCard: true }, "admin")).status).toBe(200);
  expect((await send(save, submit())).status).toBe(200);
  expect(square.customersApi.createCustomer).toHaveBeenCalledTimes(1);
});

it("keeps ambiguous, disabled and mismatched card results locked", async () => {
  await start();
  square.cardsApi.createCard.mockRejectedValueOnce(Error("unknown"));
  expect((await send(save, submit())).status).toBe(202);
  for (const cards of [[storedCard(), storedCard()], [{ ...storedCard(), enabled: false }],
    [{ ...storedCard(), referenceId: randomUUID() }], [{ ...storedCard(), customerId: "other" }]]) {
    square.cardsApi.listCards.mockResolvedValueOnce({ result: { cards } });
    expect([409, 503]).toContain((await send(recovery(), {}, "admin")).status);
    expect(op.state).toBe("reconciliation_required");
    expect(messages).toHaveLength(0);
  }
});

it("serializes five submissions and blocks simultaneous quote, status, payment, edit and delete writes", async () => {
  await start();
  const waiting = Promise.withResolvers();
  const ready = Promise.withResolvers();
  square.cardsApi.createCard.mockImplementationOnce(async () => {
    ready.resolve();
    await waiting.promise;
    return { result: { card: storedCard() } };
  });
  const first = send(save, submit());
  await ready.promise;
  try {
    const others = await Promise.all(Array.from({ length: 4 }, () => send(save, submit())));
    expect(others.map(r => r.status)).toEqual([409, 409, 409, 409]);
    for (const [path, body, method] of [
      ["/send-price", { total_cost: "200", quote_version: 9 }], ["/status", { status: "cancelled" }],
      ["/paid-status", { paid_status: "paid" }], ["", { first_name: "Changed" }], ["", {}, "DELETE"],
    ]) expect((await send(`/rides/2${path}`, body, "admin", method ?? "PATCH")).status).toBe(409);
  } finally {
    waiting.resolve();
    await first;
  }
  expect(square.cardsApi.createCard).toHaveBeenCalledTimes(1);
});

it("uses a fresh key after a definitive decline and never reflects provider detail", async () => {
  await start();
  square.cardsApi.createCard.mockRejectedValueOnce({ statusCode: 400, errors: [{ code: "CARD_DECLINED", detail: "private" }] });
  const response = await send(save, submit());
  expect(response.status).toBe(422);
  expect(await response.text()).not.toContain("private");
  const key = op.card_idempotency_key;
  expect(op.state).toBe("failed");
  expect((await send(save, submit())).status).toBe(200);
  expect(op.card_idempotency_key).not.toBe(key);
});

it.each(["reserved", "customer_pending", "customer_ready"])("safely closes interrupted %s before card submission", async state => {
  await start();
  const { reserve, advance } = await import("#db/queries/acceptance");
  const { verifyCustomerLink } = await import("#utils/cardLink");
  await reserve(verifyCustomerLink(token));
  op.state = state;
  if (state === "customer_ready") op.square_customer_id = "customer";
  expect((await send(recovery(), { closeBeforeCard: true }, "admin")).status).toBe(409);
  op.interrupted = true;
  const stale = { ...op };
  expect((await send(recovery(), {}, "admin")).status).toBe(409);
  expect((await send(recovery(), { closeBeforeCard: true }, "admin")).status).toBe(200);
  expect(await advance(stale, "card_pending")).toBeUndefined();
  expect(op.state).toBe("failed");
  expect(square.cardsApi.createCard).not.toHaveBeenCalled();
});

it.each(["timeout", "notification rollback"])("reconciles %s without retrying card creation or duplicating notices", async mode => {
  await start();
  if (mode === "timeout") square.cardsApi.createCard.mockRejectedValueOnce(Error("unknown"));
  else failNotice = true;
  expect((await send(save, submit())).status).toBe(202);
  expect(op.state).toBe(mode === "timeout" ? "reconciliation_required" : "card_pending");
  if (mode === "notification rollback") {
    expect((await send(recovery(), {}, "admin")).status).toBe(409);
    op.interrupted = true;
  }
  expect(ride.status).toBe("price_pending");
  expect(messages).toHaveLength(0);
  expect((await send(save, submit())).status).toBe(409);
  expect((await send(recovery(), {})).status).toBe(401);
  expect((await send(recovery(), {}, "user")).status).toBe(403);
  square.cardsApi.listCards.mockResolvedValueOnce({ result: { cards: [] } });
  expect((await send(recovery(), { closeBeforeCard: true }, "admin")).status).toBe(409);
  expect((await (await send(result, { token })).json()).state).toBe("processing");
  failNotice = false;
  await Promise.all([send(recovery(), {}, "admin"), send(recovery(), {}, "admin")]);
  expect(op.state).toBe("completed");
  expect(messages).toHaveLength(2);
  expect(square.cardsApi.createCard).toHaveBeenCalledTimes(1);
});
