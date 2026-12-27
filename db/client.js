import pg from "pg";
import "#utils/staging";

const url = URL.parse(process.env.DATABASE_URL);
if (!url?.hostname || !["postgres:", "postgresql:"].includes(url.protocol)) {
  throw new Error("Missing or invalid PostgreSQL DATABASE_URL");
}

const neon = url.hostname.endsWith(".neon.tech");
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

  // PgBouncer can ignore startup statement_timeout. Pin SET LOCAL and the
  // statement to one transaction, never leaving session state for another user.
  const client = await pool.connect();
  let committed = false;
  try {
    await client.query(`BEGIN; SET LOCAL statement_timeout = ${statementTimeout}`);
    const result = await client.query(text, values);
    await client.query("COMMIT");
    committed = true;
    return result;
  } finally {
    // Disconnect on failure to roll back even if a timed-out query is still running.
    client.release(!committed);
  }
}

export default { query, end: () => pool.end() };
