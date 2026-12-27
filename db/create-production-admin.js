import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { pathToFileURL } from "node:url";
import bcrypt from "bcrypt";
import pg from "pg";

const endpoint = "ep-tiny-moon-bm1e3r19";
const branch = "br-bold-block-bm2csgrc";
const directHost = `${endpoint}.c-18.us-east-1.aws.neon.tech`;

export function connectionConfig(value) {
  const url = new URL(value);
  if (!["postgres:", "postgresql:"].includes(url.protocol) ||
      url.hostname !== directHost ||
      (url.port && url.port !== "5432") || url.pathname !== "/neondb" ||
      !url.username || !url.password || url.hash || process.env.PGOPTIONS ||
      process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0") {
    throw new Error("Invalid direct production connection");
  }
  // Never forward a connectionString: pg would let query options replace TLS.
  for (const [key, setting] of url.searchParams) {
    if (key === "sslmode" && ["require", "verify-full"].includes(setting)) continue;
    if (key === "channel_binding" && setting === "require") continue;
    throw new Error("Unexpected connection option");
  }
  return {
    host: url.hostname,
    port: 5432,
    database: "neondb",
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    ssl: { rejectUnauthorized: true, minVersion: "TLSv1.2" },
    enableChannelBinding: true,
    connectionTimeoutMillis: 10000,
  };
}

export async function createFirstAdmin(client, { username, email, phone, password, confirmation }) {
  if (!/^[a-zA-Z0-9_.-]{3,64}$/.test(username) ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
      !/^\+[1-9]\d{7,14}$/.test(phone) ||
      password !== confirmation || password.trim().length < 16 ||
      Buffer.byteLength(password) > 72 || password.includes("\0")) {
    throw new Error("Invalid admin details or password confirmation");
  }
  const hash = await bcrypt.hash(password, 12);
  await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
  try {
    await client.query("SET LOCAL lock_timeout = '3s'; SET LOCAL statement_timeout = '15s'");
    const { rows: [target] } = await client.query(`
      SELECT current_database() = 'neondb' AND current_schema() = 'public'
         AND current_setting('neon.endpoint_id', true) = $1
         AND current_setting('neon.branch_id', true) = $2
         AND to_regclass('public.rides') IS NOT NULL
         AND to_regclass('public.sms_messages') IS NOT NULL
         AND to_regclass('public.sms_opt_status') IS NOT NULL
         AND EXISTS (
           SELECT FROM information_schema.columns
           WHERE table_schema = 'public' AND table_name = 'card_acceptance'
             AND column_name = 'authorization_version'
             AND column_default = '''production-v1''::text'
         )
         AND to_regclass('public.sandbox_card_acceptance') IS NULL AS verified
    `, [endpoint, branch]);
    if (!target.verified) throw new Error("Unverified production database");

    // A separate query after acquiring the lock sees the previous writer's commit.
    await client.query("LOCK TABLE public.users IN SHARE ROW EXCLUSIVE MODE");
    const existing = await client.query(`
      SELECT 1 FROM public.users
      WHERE role = 'admin' OR lower(username) = lower($1) OR lower(email) = lower($2)
      LIMIT 1
    `, [username, email]);
    if (existing.rowCount) throw new Error("Admin or login already exists");
    await client.query(`
      INSERT INTO public.users (username, email, phone_number, password, role)
      VALUES ($1, $2, $3, $4, 'admin')
    `, [username, email, phone, hash]);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

async function main() {
  const mode = process.argv[2];
  if (!process.stdin.isTTY || !process.stdout.isTTY || process.argv.length !== 3 ||
      !["--init", "--create-admin"].includes(mode)) {
    throw new Error("Interactive terminal and explicit mode required");
  }
  // Keep input in terminal mode (no kernel echo), without readline echo or history.
  const output = new Writable({ write(_chunk, _encoding, done) { done(); } });
  const rl = createInterface({ input: process.stdin, output, terminal: true, historySize: 0 });
  const abort = new AbortController();
  rl.on("SIGINT", () => abort.abort());
  rl.on("close", () => abort.abort());
  async function ask(label) {
    process.stdout.write(`${label}: `);
    const answer = await rl.question("", { signal: abort.signal });
    process.stdout.write("\n");
    return answer;
  }
  let config, details;
  try {
    console.log(`Production ${mode}: ${endpoint} / ${branch} / neondb.public. All input hidden.`);
    if (await ask(`Type ${branch} to confirm`) !== branch) return false;
    config = connectionConfig(await ask("Direct production PostgreSQL URL"));
    if (mode === "--create-admin") {
      details = {
        username: await ask("Username"),
        email: await ask("Email"),
        phone: await ask("Phone (+country code and digits)"),
        password: await ask("New password (16+ characters, max 72 UTF-8 bytes)"),
        confirmation: await ask("Repeat password"),
      };
    }
  } finally {
    rl.close();
  }

  const client = new pg.Client(config);
  try {
    await client.connect();
    if (mode === "--init") {
      const sql = await readFile(new URL("./production-init.sql", import.meta.url), "utf8");
      await client.query(sql);
    } else {
      await createFirstAdmin(client, details);
    }
    return true;
  } finally {
    // Closing also rolls back any failed multi-statement initialization.
    await client.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // Never print driver/URL errors: they can contain credentials or row contents.
  const success = await main().catch(() => false);
  if (success) console.log("Production operation committed.");
  else {
    console.error("Production operation refused or failed. Verify state before retrying; see db/production-setup.md.");
    process.exitCode = 1;
  }
}
