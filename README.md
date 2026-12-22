# Backend Template

You can use this repository as a template for your backend. It comes with a `users` table
as well as routes to register and login.

## Usage

For an existing local database, run `psql -d martedb -v ON_ERROR_STOP=1 -f db/migrations/006_ride_details.sql` before deploying the updated ride form. Do not reset the database. The public form records `luggage_count` (whole pieces, including zero), `invoice_delivery` (`text` or `email`) and `invoice_email` for email delivery only. Staff use the admin ride details to invoice manually in the separate application. Existing bookings can have no preference.

1. Change the name of the package in `package.json`.
2. Change the database name from `foobar` in the `db:schema` script.
3. Update the environment variables in `example.env` and rename the file to `.env`.
