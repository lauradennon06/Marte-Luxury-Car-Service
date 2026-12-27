# Production card storage and manual invoicing

This is a fresh launch, not a migration of Sandbox customers. Obtain separate
approval for hosted setup, database initialization, administrator creation,
deployment and live testing. Keep public traffic off until verification.

## Configuration

Use separate Vercel projects and production-scoped settings, never Preview or
staging. Confirm the hostnames in Vercel; do not infer them from staging.

- `APP_ENV=production`. Confirm Vercel supplies `VERCEL=1`, `NODE_ENV=production`,
  `VERCEL_ENV=production`, `VERCEL_GIT_COMMIT_REF=main` and
  `VERCEL_PROJECT_PRODUCTION_URL`. Independently set `PRODUCTION_PROJECT_HOST`
  to the latter backend project hostname (no scheme).
- `FRONTEND_URL` and `BACKEND_URL`: distinct canonical public HTTPS origins,
  no path or trailing slash. Only the configured backend host is served.
  Set `CORS_ORIGIN` to `FRONTEND_URL`. Build the frontend with
  `VITE_PRODUCTION_ORIGIN` and `VITE_API` matching those two origins respectively,
  plus the site's restricted `VITE_GOOGLE_MAPS_API_KEY`. Keep review SMS off.
- `DATABASE_URL`: production pooler on
  `ep-tiny-moon-bm1e3r19-pooler.c-18.us-east-1.aws.neon.tech`, port 5432,
  database `neondb`, verified TLS. Only `sslmode` and `channel_binding` URL
  options are accepted. Use a new production-only `JWT_SECRET` generated
  from at least 32 random bytes. Never copy staging secrets.
- `SQUARE_ENV=production`, `SQUARE_APPLICATION_ID` (`sq0idp-`),
  `SQUARE_LOCATION_ID`, `SQUARE_ACCESS_TOKEN` from the same production app
  and merchant. Confirm token status, active location, customer search/create
  and card list/create permissions. Remove `STAGING_SQUARE_MODE` and all
  `SQUARE_SANDBOX_*` settings. No provider secrets in frontend builds.
- Create the backend Vercel Firewall rate limit `production-cards` (20 per IP
  per 60 seconds, deny). Verify the trusted client IP and host headers. Missing
  or failing limits block all three public card POSTs.
- Set `TWILIO_ACCOUNT_SID`, `TWILIO_API_KEY_SID`, `TWILIO_API_KEY_SECRET`,
  `TWILIO_PHONE_NUMBER`, `TWILIO_AUTH_TOKEN`, `ADMIN_PHONE_NUMBER` and
  `TWILIO_WEBHOOK_BASE_URL` (same as `BACKEND_URL`). Verify sender approval,
  inbound signed POST to `/webhooks/twilio/sms`, STOP and START handling.
  Booking texts require that booking's consent. A no-text flag or current
  opt-out overrides it. Booking does not enroll a number globally. Real SMS can run when
  production is configured even if card storage is disabled.
- Follow the [database and administrator procedure](db/production-setup.md).
  Never run reset, seed or Sandbox migrations in production.
- Only after approval set `PRODUCTION_CARDS_ENABLED=true`. Verify the hosted
  `/save-card` rewrite, CSP, Square production SDK and secure fragment handling
  on mobile, then test a controlled quote with explicit consent. Verify the
  intended merchant, profile, stored card and unpaid ride before admitting traffic.

## Operating procedure

Send quotes only through the dashboard. If delivery is uncertain check Twilio
before acting; repeating an unchanged current quote does not resend it. Do not
copy signed links into support logs. The seven-day customer fragment is bound
to the ride, version and amount. The only customer APIs are JSON POSTs under
`/payments`: `card-session`, `save-card`, `card-result`. The customer accepts
the quote and authorizes storage separately (`production-v1`). Storage is not
payment or final ride approval. Check the dashboard even if an admin SMS fails.

For an interrupted submission, check the result first. Administrators use
**Pending card acceptance** (`GET /payments/acceptance`, authenticated
`POST /payments/acceptance/:id/reconcile`). Wait 90 seconds for active workers;
explicit reconciliation states can be reviewed immediately. Close a pre-card
attempt only after checking the customer result. A verified customer is reused
on retry for that quote. After a possible card write, reconcile by exact
operation reference and customer, never by phone alone. Leave ambiguous results
locked and contact Square support; do not resubmit, reset rows or charge.
Disabling the flag blocks new storage and recovery but preserves write locks.
Stop traffic, retain all records and restore the verified configuration under
approval for recovery. Never roll back to an unguarded writer.

After approval and service, find the customer in Square Directory by booking
name and contact details. Verify the saved customer ID and card details against
the admin ride. Use the **ride's** invoice delivery choice and destination,
not an assumed profile default. Respect opt-outs and no-text bookings; confirm
an alternate channel manually if needed. Create and send the invoice manually
in Square with gratuity optional, not automatic. Update payment status manually.
The app does not create invoices, charge cards or synchronize payments.

## Offline regression

In a clean disposable source copy with installed dependencies, no env files,
no provider credentials, and local PostgreSQL tools on PATH, omit the repository
Vitest config (it loads `.env`). Run `TEST_LOCAL_POSTGRES=1 node_modules/.bin/vitest run routes`
and `node --test db/production-setup.check.js` as a non-root user. Both database
checks use private disposable socket-only clusters; provider requests are mocked.
For existing staging setup and recovery see the [README](README.md).
