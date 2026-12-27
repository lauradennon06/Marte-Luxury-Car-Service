# Backend Template

You can use this repository as a template for your backend. It comes with a `users` table
as well as routes to register and login.

## Usage

### Local staging login (Node 22.3+)

From the backend directory run `env -i PATH="$PATH" node staging.js` on macOS/Linux.
Only `DATABASE_URL` and optional `JWT_SECRET` are read from the ignored `.env.staging`.
The launcher requires the exact staging pooler, binds to `127.0.0.1:3000`, and
generates an in-memory signing key if absent (log in again after a restart).
Do not use `npm start` or `npm run dev` for staging: they load `.env`.
In the frontend directory run `VITE_API=http://127.0.0.1:3000 npm run dev -- --host 127.0.0.1 --port 5173 --strictPort`
and open `http://127.0.0.1:5173/login`.

Staging is identified by `APP_ENV=staging`, the staging Git ref on Vercel,
the staging project domain, or the staging database hostname. It blocks payment
routes and SMS delivery, including TwiML replies, even with provider credentials.
The pooled Neon client uses a transaction-local 12-second statement timeout
and a 15-second driver timeout per query. No schema changes are necessary.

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
