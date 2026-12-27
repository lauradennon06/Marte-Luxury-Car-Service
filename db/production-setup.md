# Phase 1: fresh production database

These are **manual, separately approved operations**, not deployment hooks. Run
from `back-end/backend` with Node 22+ and the project's installed dependencies.
Do not run `db:reset`, `db:schema`, `db:seed`, or the development migrations on
production. Never paste connection strings, hashes or passwords into tickets,
shell commands, environment files or logs.

1. Keep application traffic and other writers stopped. Confirm the recovery
   plan and independently verify the **direct** primary in the Neon console:
   `ep-tiny-moon-bm1e3r19.c-18.us-east-1.aws.neon.tech:5432`,
   branch `br-bold-block-bm2csgrc`, database `neondb`, schema `public`.
   Use an authorized operator role, a trusted interactive terminal and a clean
   shell without `PGOPTIONS`, debugging, session recording or TLS overrides.
   Retrieve the direct URL from the secret manager only at the hidden prompt.
   A pooled URL, another region or extra connection options are not accepted.
   The client enforces certificate and hostname verification, including for
   URLs specifying `sslmode=require`.
2. Before writing, check identity and schema through a trusted read-only
   session on that same target using the intended initialization role:

   ```sql
   BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
   SET LOCAL lock_timeout = '3s';
   SET LOCAL statement_timeout = '15s';
   SELECT current_database(), current_schema(),
          current_setting('neon.endpoint_id', true) AS endpoint,
          current_setting('neon.branch_id', true) AS branch;
   SELECT pg_describe_object(d.classid, d.objid, d.objsubid), d.deptype,
          a.defaclobjtype, a.defaclacl
   FROM pg_catalog.pg_depend d
   LEFT JOIN pg_catalog.pg_default_acl a
     ON d.classid = 'pg_catalog.pg_default_acl'::regclass AND a.oid = d.objid
   WHERE d.refclassid = 'pg_catalog.pg_namespace'::regclass
     AND d.refobjid = 'public'::regnamespace;
   ```

   Expect `neondb`, `public`, `ep-tiny-moon-bm1e3r19`, `br-bold-block-bm2csgrc`.
   In this same read-only transaction execute **only** the complete `DO $guard$`
   through `$guard$;` block from [production-init.sql](production-init.sql),
   then `ROLLBACK;` whether it succeeds or fails. Never supply identity settings
   yourself. Stop on any error, missing setting or unexpected result.

   The guard accepts zero dependencies or exactly these two `pg_default_acl`
   records with automatic (`a`) dependencies on `public`, no extension
   association, owner and grantor `cloud_admin`, and only `neon_superuser`
   as grantee. Every privilege must have the grant option:

   - Tables (`r`): DELETE, INSERT, MAINTAIN, SELECT, TRUNCATE, UPDATE.
   - Sequences (`S`): SELECT, UPDATE, USAGE.

   Do not initialize as `cloud_admin`. A partial pair, different grants or any
   additional schema object must stop initialization. Do not remove or alter
   administrative privileges. The initialization transaction repeats this check.
3. Run `node db/create-production-admin.js --init`. Re-enter the branch ID,
   then supply the direct URL. This runs only `production-init.sql` in one
   transaction. Do not run the SQL through an unverified client. Verify:

   ```sql
   SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY 1;
   SELECT column_default FROM information_schema.columns
   WHERE table_schema = 'public' AND table_name = 'card_acceptance'
     AND column_name = 'authorization_version';
   SELECT count(*) FROM public.users;
   ```

   Expect exactly `card_acceptance`, `rides`, `sms_messages`, `sms_opt_status`,
   `users`, default `'production-v1'::text` and zero users. This is the final
   schema through 012 with the production equivalent of 011; no seed data.
   Do not run 012 again after initialization.
4. With separate first-admin approval, run
   `node db/create-production-admin.js --create-admin`. All input is hidden.
   Confirm the branch and direct URL again. Enter a unique username (3–64
   letters, digits, dots, underscores or hyphens), email, international phone
   (`+` followed by 8–15 digits), then a unique password-manager-generated
   password twice (at least 16 characters, at most 72 UTF-8 bytes). Store it
   only in the approved vault. The script hashes with bcrypt, locks the users
   table and refuses existing admins or colliding logins; it never promotes,
   resets or replaces accounts.
5. Verify `SELECT count(*) FROM public.users WHERE role = 'admin' AND is_active;`
   returns one. Record the approvals and nonsecret results. Do not start
   traffic until the remaining launch checks have been approved.

On failure or disconnect, stop and verify the committed state before deciding
what to do. Uncommitted work rolls back; a lost commit acknowledgment is
ambiguous. Neither step undoes a previous committed step. Never drop existing
objects or weaken a guard to retry. Escalate unexpected state for a reviewed
restore or migration.

## Local validation only

With PostgreSQL 18 `initdb` and `pg_ctl` on PATH, run `node --test db/production-setup.check.js`
as a non-root user. The test starts its own private Unix-socket-only PostgreSQL
cluster in the working directory, simulates server identity there, tests the
verified ACL pair, altered privileges and unexpected objects, compares
the schema with a separate local reference database, tests rollback and
concurrent bootstrap, then stops and removes the cluster. It does not establish
whether the hosted server exposes the required identity settings.
