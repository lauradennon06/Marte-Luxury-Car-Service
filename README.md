# Backend Template

You can use this repository as a template for your backend. It comes with a `users` table
as well as routes to register and login.

## Usage

### Vercel deployment

Vercel detects the default Express export in `app.js` as one function.
Keep internal routers and their tests in `routes/`, not Vercel's reserved
root `api/` directory. Express mount paths in `app.js` define the public URLs.
`server.js` starts the local listener.

### Independent ride submissions

For existing staging databases through 011, separately approve and apply
[012](db/migrations/012_independent_ride_requests.sql) once before enabling the
updated backend. It removes only the one-unconfirmed-ride phone index and adds
submission IDs and fingerprints. Existing rides keep their IDs and data.
Do not rerun 002 or reset the database. Fresh production setup already includes
the change. Coordinate the frontend release: older forms without an ID must reload.

`POST /rides` and `POST /rides/schedule` require a fresh UUID v4 `submission_id`
per booking. Retry the same body and ID after a lost response. The first insert
returns 201; retries return 200 with `replayed: true` and no repeat notifications.
Reusing an ID for a different booking returns 409.

Customers can reply `DECLINE 42` for ride 42. Only pending or price-pending
requests matching the sender with booking consent and texts enabled qualify.
A bare `DECLINE` requires exactly one eligible ride; otherwise the customer must
clarify. Declines request administrator review, never automatic cancellation.
Opt-outs remain phone-wide. Only the signed ride-specific link accepts a quote.

### Local staging login (Node 22.3+)

From the backend directory run `env -i PATH="$PATH" node staging.js` on macOS/Linux.
The launcher reads `DATABASE_URL`, optional `JWT_SECRET` and only explicitly opted-in
Sandbox settings from the ignored `.env.staging`. It does not load `.env`.
The launcher requires the exact staging pooler, binds to `127.0.0.1:3000`, and
generates an in-memory signing key if absent (log in again after a restart).
Do not use `npm start` or `npm run dev` for staging: they load `.env`.
In the frontend directory run `VITE_API=http://127.0.0.1:3000 npm run dev -- --host 127.0.0.1 --port 5173 --strictPort`
and open `http://127.0.0.1:5173/login`.

Staging is identified by `APP_ENV=staging`, the staging Git ref on Vercel,
the staging project domain, or the staging database hostname. Payments and SMS
delivery (including TwiML replies) stay blocked even with provider credentials.
The pooled Neon client uses a transaction-local 12-second statement timeout
and a 15-second driver timeout per query.

### Phase 2A: Sandbox card storage (off by default)

Do not deploy this backend to staging until [011](db/migrations/011_sandbox_card_acceptance.sql)
has been separately approved, applied after 010 and verified. Even with storage off,
the outbox and staging ride mutations consult the operation table. Never run the
destructive fresh-install schema on an existing database. The migration adds an
empty table and indexes; it does not backfill rides. Acceptance history restricts
ride deletion, including through user deletion. Manual approval and no-text
bookings do not require a card. The general status endpoint cannot set
`customer_confirmed`.

In staging, approving a booking and recording its `booking_confirmed` simulation
share one transaction. Already-approved rides are not notified again. No-text
bookings, missing booking consent and SMS opt-outs suppress the message only.
For approved rides, the staging day-before form applies the same SMS eligibility
rules and records `day_before_confirmation` in the outbox without contacting Twilio.

Only administrators can complete an approved ride. The database checks pickup
time in America/New_York on the status update. Early completion requires enabled
staging Sandbox mode, a saved card and a completed acceptance matching the ride,
customer, quote version and amount. Eligible staging notifications are recorded
as `ride_completed` in the same transaction. Completion does not change payment
status, charge a card or issue an invoice. Use the Square customer ID in the
admin ride details to match the customer when invoicing manually in Square.

For a future authorized test only, use the backend staging project's environment
tracking `staging`, not a live project. Require `APP_ENV=staging`, `SQUARE_ENV=sandbox`,
`STAGING_SQUARE_MODE=sandbox_cards`, `SQUARE_SANDBOX_APPLICATION_ID`,
`SQUARE_SANDBOX_LOCATION_ID`, `SQUARE_SANDBOX_ACCESS_TOKEN`, the existing stable
staging `JWT_SECRET`, exact pooled staging `DATABASE_URL` for `neondb`, and the
hosted staging `CORS_ORIGIN`. Do not mix in generic Square settings. Do not put
secrets in Vite, Git, shell arguments or test reports. Vercel must expose its
project domain, environment and Git ref system variables. Preview deployments
remain blocked. The browser action is hosted staging only; local automated tests
must mock provider networking. On the staging backend configure a Vercel Firewall
`@vercel/firewall` rate limit ID `sandbox-cards` (20 requests per IP per 60 seconds,
deny). All three public POST routes share it, including invalid links. Missing rules
or unavailable checks block access. The loopback launcher does not use Vercel.

Only the dedicated Sandbox client can validate token/application and active
merchant location, create a synthetic customer, store a card or look up a card.
The customer is operation-specific, not matched by phone. Check these capabilities
against Sandbox before acceptance testing; configuration validation failure blocks
new storage. Use synthetic bookings and Square test cards only. No payment,
refund, invoice, webhook or SMS delivery is part of acceptance. Never log request
bodies, provider payloads, credentials or URLs containing link material.

#### Recovery runbook

The admin outbox lists active attempts. A customer with a valid customer link can
check the read-only POST `/payments/card-result` (link in JSON body only). A lost
response is not a decline. If the link expired, contact an administrator.

1. Refresh the outbox. Check the ride and version; do not create a replacement quote.
   Ride mutations lock the ride before inspecting the operation, even when Sandbox is off.
2. For an interrupted `reserved`, `customer_pending` or `customer_ready` operation,
   wait at least 90 seconds after the last transition. **Close interrupted pre-card
   attempt** requires an exact, unique Square customer reference match if creation
   was uncertain (including `reconciliation_required` without a customer). Empty,
   paginated or ambiguous results stay locked; verify with Square support. Closure
   fences the old worker. Reopen the current link and tokenize anew; a new attempt
   on the same quote reuses the verified customer, including after a card decline.
3. For `card_pending` (after 90 seconds) or `reconciliation_required` with a customer, **Reconcile Sandbox card**
   only reads Square by stored customer and operation reference. Exactly one enabled,
   matching card allows atomic local completion and simulated notices. A repeated
   reconciliation cannot issue a card or repeat the completion notices. No raw
   source token is retained or replayed. A timeout, missing card or empty search
   does NOT prove rejection. Never unlock based on age.
4. If still unresolved, stop submissions, ensure the original worker has terminated,
   check the correct Sandbox merchant and request history with Square support using
   the operation reference and persisted idempotency key. If a card exists, resolve
   any identity discrepancy and reconcile. Only after authoritative confirmation
   that the exact request did not and cannot create a card, obtain separate approval
   for an audited operator transaction: lock the ride first, then the exact operation;
   verify unchanged version, amount, unpaid status, no saved card and the pending
   state, then conditionally mark that one operation failed. Require one affected
   row or roll back. Retain history. There is no customer or admin force-unlock API.

#### Emergency disablement and compatibility

Remove `STAGING_SQUARE_MODE` and redeploy the staging backend. Environment changes
do not update old Vercel deployments or in-flight functions. Restrict/remove all
older deployment URLs and aliases, including any pre-011 backend that can mutate
rides without the reservation guard. For immediate containment revoke the dedicated
Sandbox token at Square, stop new traffic, and review outstanding operations. Do
not roll back to an unguarded writer with outstanding attempts. Re-enable only
under separate approval for recovery. Do not drop the table or reset rides.

011 remains staging-only. Production uses the same protected workflow but
separate credentials, signed links and `card_acceptance` storage. The legacy
card routes have been retired. See the [production checklist](SQUARE_SETUP.md)
and [fresh database procedure](db/production-setup.md) before any live rollout.
Never reuse Sandbox IDs, keys or data in production.

The separate seed script requires `SEED_ADMIN_PASSWORD` at runtime and has no
default password. Do not run it for an existing staging account.

### Quote delivery

The new routes require migration `010_quote_delivery.sql` after 009. Do not use
the destructive schema reset for existing databases. Deploy the customer form
with `sms_consent: true` before requiring the new API contract. Existing rides
without recorded consent cannot be quoted; phone edits invalidate that consent.
Manual no-text scheduling remains available.

Submit the current `quote_version` with the price. A stale version returns 409.
Saving the same active price does not resend. Staging records acknowledgments
and quotes as `simulated` in `sms_messages`, never as provider deliveries. A
missing current quote message can be retried without changing the quote.
Only staging admins can list, retry or open previews. Seven-day links expire
from the original quote time. The admin preview never loads Square.

For an existing local database, run `psql -d martedb -v ON_ERROR_STOP=1 -f db/migrations/006_ride_details.sql -f db/migrations/007_ride_vehicle.sql` before deploying the updated ride forms. Do not reset the database. Public requests and admin bookings record `vehicle_type`, `luggage_count` (whole pieces, including zero), `invoice_delivery` (`text` or `email`) and `invoice_email` for email delivery only. Staff use the admin ride details to invoice manually in the separate application. Existing bookings can have no preference.

Before deploying hourly requests, apply `psql -d martedb -v ON_ERROR_STOP=1 -f db/migrations/008_hourly_rides.sql`. A point-to-point ride requires `dropoff_location`. An hourly ride instead sends `hourly_duration` as `"3"` through `"7"` or `"8+"`, with no drop-off, luggage, or flight details. `8+` is a quote request; confirm the exact duration with the customer before booking.

Apply `psql -d martedb -v ON_ERROR_STOP=1 -f db/migrations/009_ride_service_type.sql` after migration 008 to store the selected service type. Airport transfers use the same fields as point-to-point rides and are labeled separately in the dashboard.

Google review texts are deferred for this release. Leave `ENABLE_RIDE_REVIEW_SMS` (backend) and `VITE_ENABLE_RIDE_REVIEW_SMS` (frontend build) unset to keep both the endpoint and button disabled. `GOOGLE_REVIEW_URL` alone does not enable sending. Before enabling the feature later, review the SMS copy against Google's review policy and set `GOOGLE_REVIEW_URL` to the direct link from Google Business Profile under **Read Reviews → Get more reviews**. Admins must confirm that the ride took place and that the customer agreed to a review request by text. Bookings with texts disabled and numbers without current SMS opt-in cannot receive it.

1. Change the name of the package in `package.json`.
2. Change the database name from `foobar` in the `db:schema` script.
3. Update the environment variables in `example.env` and rename the file to `.env`.
