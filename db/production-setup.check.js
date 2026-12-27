// Run directly with node --test; the application's Vitest config loads an env file.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import bcrypt from "bcrypt";
import pg from "pg";
import { connectionConfig, createFirstAdmin } from "./create-production-admin.js";
import { startTestCluster } from "./testCluster.js";

const sql = readFileSync(new URL("./production-init.sql", import.meta.url), "utf8");
const endpoint = "ep-tiny-moon-bm1e3r19";
const admin = {
  username: "first-admin",
  email: "first@example.invalid",
  phone: "+12025550100",
  password: "disposable-test-password",
  confirmation: "disposable-test-password",
};

test("only direct, verified TLS connections are configured", () => {
  const host = `${endpoint}.c-18.us-east-1.aws.neon.tech`;
  const url = `postgresql://operator:example@${host}/neondb`;
  const config = connectionConfig(`${url}?sslmode=require&channel_binding=require`);
  assert.equal(config.host, host);
  assert.equal(config.ssl.rejectUnauthorized, true);
  assert.equal(config.connectionString, undefined);
  for (const bad of [
    url.replace(endpoint, `${endpoint}-pooler`), url.replace(endpoint, "other"),
    url.replace("us-east-1", "us-east-2"), url.replace("c-18", "c-2"),
    url.replace(host, `${host}.example.org`), url.replace("neondb", "other"),
    `${url}?sslmode=disable`, `${url}?host=other`, `${url}?options=other`,
  ]) assert.throws(() => connectionConfig(bad));
});

test("fresh schema and admin bootstrap on a private socket-only cluster", async (t) => {
  const { host, stop } = startTestCluster();
  const clients = [];
  t.after(async () => {
    await Promise.allSettled(clients.map(client => client.end()));
    stop();
  });
  async function connect(database) {
    const client = new pg.Client({ host, database, user: "tester", ssl: false, port: 5432 });
    await client.connect();
    clients.push(client);
    assert.equal((await client.query("SHOW listen_addresses")).rows[0].listen_addresses, "");
    return client;
  }
  const root = await connect("postgres");
  await root.query("CREATE DATABASE neondb");
  await root.query("CREATE DATABASE reference");
  const db = await connect("neondb");
  const other = await connect("neondb");
  async function refused(client, text = sql) {
    await assert.rejects(client.query(text));
    await client.query("ROLLBACK");
  }
  await refused(root);
  for (const option of ["neon.branch_id", "neon.endpoint_id", "search_path"]) {
    await db.query(`SET ${option} = 'other'`);
    await refused(db);
    await db.query(`RESET ${option}`);
  }
  await db.query("CREATE VIEW existing AS SELECT 1 AS x");
  await refused(db);
  await db.query("DROP VIEW existing");
  const preflight = sql.slice(sql.indexOf("DO $guard$"), sql.indexOf("SET LOCAL search_path"));
  async function checkPreflight() {
    await db.query("BEGIN READ ONLY");
    await db.query(preflight);
    await db.query("ROLLBACK");
  }
  await checkPreflight();
  await assert.rejects(db.query(sql.replace("COMMIT;", "SELECT 1 / 0; COMMIT;")), /division by zero/);
  await db.query("ROLLBACK");

  await db.query("CREATE ROLE cloud_admin; CREATE ROLE neon_superuser; CREATE ROLE unexpected");
  const defaults = "ALTER DEFAULT PRIVILEGES FOR ROLE cloud_admin IN SCHEMA public";
  const tables = `${defaults} GRANT DELETE, INSERT, MAINTAIN, SELECT, TRUNCATE, UPDATE
    ON TABLES TO neon_superuser WITH GRANT OPTION`;
  const sequences = `${defaults} GRANT SELECT, UPDATE, USAGE ON SEQUENCES TO neon_superuser WITH GRANT OPTION`;
  const guardError = /Unexpected public schema objects or default privileges/;
  // Each variant runs in the disposable database and rolls back with the rejected guard.
  for (const [name, setup] of [
    ["incomplete pair", tables],
    ["unexpected object", `${tables}; ${sequences}; CREATE VIEW extra AS SELECT 1 AS x`],
    ["extra ACL", `${tables}; ${sequences}; ${defaults} GRANT EXECUTE ON FUNCTIONS TO unexpected`],
    ["wrong creator", `${tables}; ${sequences.replace("cloud_admin", "unexpected")}`],
    ["wrong grantee", `${tables.replace("neon_superuser", "unexpected")}; ${sequences}`],
    ["extra grantee", `${tables}; ${sequences}; ${defaults} GRANT SELECT ON TABLES TO unexpected`],
    ["missing privilege", `${tables.replace("MAINTAIN,", "")}; ${sequences}`],
    ["extra privilege", `${tables.replace("DELETE,", "DELETE, REFERENCES,")}; ${sequences}`],
    ["missing grant option", `${tables}; ${sequences.replace("WITH GRANT OPTION", "")}`],
  ]) {
    await t.test(`refuses ${name}`, async () => {
      await assert.rejects(db.query(sql.replace("BEGIN;", `BEGIN; ${setup};`)), guardError);
      await db.query("ROLLBACK");
    });
  }
  await db.query(`${tables}; ${sequences}`);
  await checkPreflight();
  const aclSnapshot = "SELECT oid, defaclacl::text FROM pg_default_acl WHERE defaclnamespace='public'::regnamespace ORDER BY oid";
  const before = await db.query(aclSnapshot);
  assert.equal(before.rowCount, 2);
  await db.query(sql);
  assert.deepEqual((await db.query(aclSnapshot)).rows, before.rows);
  await refused(db);

  // Build a separate reference DB from the committed development schema.
  const reference = await connect("reference");
  const source = readFileSync(new URL("./schema.sql", import.meta.url), "utf8")
    .replace(/^\\ir (.+)$/gm, (_, file) => readFileSync(new URL(file, import.meta.url), "utf8"));
  const migration = readFileSync(new URL("./migrations/012_independent_ride_requests.sql", import.meta.url), "utf8");
  assert.ok(source.includes(migration));
  await reference.query(source.replace(migration, ""));
  const insertRide = `INSERT INTO rides (first_name, last_name, phone_number, pickup_location,
    dropoff_location, pickup_date, pickup_time, num_passengers)
    VALUES ('Test', 'Rider', $1, 'Station', 'Airport', '2099-12-01', '10:00', 1) RETURNING id`;
  const existing = await reference.query(insertRide, ["2025550101"]);
  await assert.rejects(reference.query(insertRide, ["+12025550101"]), { code: "23505" });
  await reference.query(migration);
  await reference.query(insertRide, ["+12025550101"]);
  assert.deepEqual((await reference.query("SELECT id FROM rides WHERE phone_number = '2025550101'")).rows, existing.rows);
  const catalog = `
    SELECT table_name AS relation, column_name AS item,
      concat_ws(':', ordinal_position, data_type, character_maximum_length,
        numeric_precision, numeric_scale, is_nullable, column_default) AS definition
      FROM information_schema.columns WHERE table_schema = 'public'
    UNION ALL
    SELECT tablename, indexname, indexdef FROM pg_indexes WHERE schemaname = 'public'
    UNION ALL
    SELECT conrelid::regclass::text, conname, pg_get_constraintdef(oid)
      FROM pg_constraint WHERE connamespace = 'public'::regnamespace
  `;
  const snapshot = async client => (await client.query(catalog)).rows.map(row =>
    JSON.stringify(row).replaceAll("sandbox_card", "card").replaceAll("sandbox-v1", "production-v1")
  ).sort();
  const expected = await snapshot(reference);
  const actual = (await db.query(catalog)).rows.map(row => JSON.stringify(row)).sort();
  assert.deepEqual(actual, expected);

  await assert.rejects(createFirstAdmin(db, { ...admin, confirmation: "wrong" }));
  await db.query("SET neon.branch_id = 'other'");
  await assert.rejects(createFirstAdmin(db, admin), /Unverified/);
  await db.query("RESET neon.branch_id");
  const results = await Promise.allSettled([
    createFirstAdmin(db, admin),
    createFirstAdmin(other, { ...admin, username: "second", email: "second@example.invalid" }),
  ]);
  assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
  assert.match(results.find(result => result.status === "rejected").reason.message, /already exists/);
  const users = await db.query("SELECT role, password FROM public.users");
  assert.equal(users.rowCount, 1);
  assert.equal(users.rows[0].role, "admin");
  assert.ok(await bcrypt.compare(admin.password, users.rows[0].password));
});
