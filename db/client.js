import pg from "pg";
import { acceptanceTable, isStaging, productionHost, productionReady } from "#utils/staging";

const url = URL.parse(process.env.DATABASE_URL);
if (!url?.hostname || !["postgres:", "postgresql:"].includes(url.protocol)) {
  throw new Error("Missing or invalid PostgreSQL DATABASE_URL");
}

const neon = url.hostname.endsWith(".neon.tech");
if (!isStaging && !productionReady && (process.env.VERCEL || process.env.APP_ENV === "production" ||
    url.hostname === productionHost || url.hostname === productionHost.replace("-pooler.", "."))) {
  throw new Error("Production database or deployment identity mismatch. Startup cancelled.");
}
const pooledNeon = neon && url.hostname.split(".")[0].endsWith("-pooler");
// pg parses URL options after the constructor options, including SSL settings.
if (neon) url.searchParams.set("sslmode", "verify-full");
const statementTimeout = 12000;

const pool = new pg.Pool({
  connectionString: url.href,
  max: 3,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000,
  query_timeout: 15000,
  statement_timeout: statementTimeout,
});

pool.on("error", () => {
  console.error("Unexpected idle PostgreSQL connection error.");
});

async function query(text, values) {
  if (!pooledNeon) return pool.query(text, values);
  return transaction(client => client.query(text, values));
}

async function transaction(work) {
  // PgBouncer can ignore startup statement_timeout. Pin SET LOCAL and the
  // statement to one transaction, never leaving session state for another user.
  const client = await pool.connect();
  let committed = false;
  try {
    await client.query(`BEGIN; SET LOCAL statement_timeout = ${statementTimeout}`);
    const result = await work(client);
    await client.query("COMMIT");
    committed = true;
    return result;
  } finally {
    // Disconnect on failure to roll back even if a timed-out query is still running.
    client.release(!committed);
  }
}

// Every writer locks the ride first, then reads the operation in a
// separate statement so a waiter sees the preceding reservation's commit.
async function lockRide(client, id) {
  const { rows } = await client.query("SELECT * FROM rides WHERE id = $1 FOR UPDATE", [id]);
  return rows[0];
}

async function mutateRide(id, sql, values, { deleting = false, onStatusChange } = {}) {
  if (!isStaging && !productionReady) return query(sql, values);
  return transaction(async client => {
    const before = await lockRide(client, id);
    const { rowCount } = await client.query(
      `SELECT 1 FROM ${acceptanceTable} WHERE ride_id = $1
       AND ($2 OR state NOT IN ('completed', 'failed')) LIMIT 1 FOR UPDATE`,
      [id, deleting],
    );
    if (rowCount) throw Object.assign(new Error("Acceptance conflict"), { code: "ACCEPTANCE_CONFLICT" });
    const result = await client.query(sql, values);
    const after = result.rows[0];
    if (isStaging && onStatusChange && before && after && before.status !== after.status) {
      await onStatusChange(client, after);
    }
    if (!deleting && before?.quoted_at && after && before.quote_version === after.quote_version &&
        after.quote_version > 0 && !before.square_card_id &&
        (before.status !== after.status || before.paid_status !== after.paid_status ||
         bookingFields.some(key => String(before[key]) !== String(after[key])))) {
      const invalidated = await client.query(
        `UPDATE rides SET quote_version = quote_version + 1, quoted_at = NULL,
           payment_link_sent_at = NULL WHERE id = $1 RETURNING *`, [id],
      );
      Object.assign(after, invalidated.rows[0]);
    }
    return result;
  });
}

const bookingFields = [
  "first_name", "last_name", "email", "phone_number", "pickup_location", "dropoff_location",
  "pickup_date", "pickup_time", "num_passengers", "special_requests", "flight_information",
  "vehicle_type", "luggage_count", "hourly_duration", "service_type", "total_cost",
  "invoice_delivery", "invoice_email",
];

export default { query, transaction, lockRide, mutateRide, end: () => pool.end() };
