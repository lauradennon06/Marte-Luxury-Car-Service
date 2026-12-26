# Backend Template

You can use this repository as a template for your backend. It comes with a `users` table
as well as routes to register and login.

## Usage

For an existing local database, run `psql -d martedb -v ON_ERROR_STOP=1 -f db/migrations/006_ride_details.sql -f db/migrations/007_ride_vehicle.sql` before deploying the updated ride forms. Do not reset the database. Public requests and admin bookings record `vehicle_type`, `luggage_count` (whole pieces, including zero), `invoice_delivery` (`text` or `email`) and `invoice_email` for email delivery only. Staff use the admin ride details to invoice manually in the separate application. Existing bookings can have no preference.

Before deploying hourly requests, apply `psql -d martedb -v ON_ERROR_STOP=1 -f db/migrations/008_hourly_rides.sql`. A point-to-point ride requires `dropoff_location`. An hourly ride instead sends `hourly_duration` as `"3"` through `"7"` or `"8+"`, with no drop-off, luggage, or flight details. `8+` is a quote request; confirm the exact duration with the customer before booking.

Apply `psql -d martedb -v ON_ERROR_STOP=1 -f db/migrations/009_ride_service_type.sql` after migration 008 to store the selected service type. Airport transfers use the same fields as point-to-point rides and are labeled separately in the dashboard.

Google review texts are deferred for this release. Leave `ENABLE_RIDE_REVIEW_SMS` (backend) and `VITE_ENABLE_RIDE_REVIEW_SMS` (frontend build) unset to keep both the endpoint and button disabled. `GOOGLE_REVIEW_URL` alone does not enable sending. Before enabling the feature later, review the SMS copy against Google's review policy and set `GOOGLE_REVIEW_URL` to the direct link from Google Business Profile under **Read Reviews → Get more reviews**. Admins must confirm that the ride took place and that the customer agreed to a review request by text. Bookings with texts disabled and numbers without current SMS opt-in cannot receive it.

1. Change the name of the package in `package.json`.
2. Change the database name from `foobar` in the `db:schema` script.
3. Update the environment variables in `example.env` and rename the file to `.env`.
