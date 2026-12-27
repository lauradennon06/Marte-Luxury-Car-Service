BEGIN;
SET LOCAL lock_timeout = '3s';

-- Existing rides predate submission IDs and retain their original data.
ALTER TABLE public.rides
  ADD COLUMN submission_id uuid UNIQUE,
  ADD COLUMN submission_hash text;
DROP INDEX public.rides_one_unconfirmed_per_phone;

COMMIT;
