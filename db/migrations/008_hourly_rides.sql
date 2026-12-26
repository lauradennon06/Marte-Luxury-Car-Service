BEGIN;

ALTER TABLE rides ADD COLUMN IF NOT EXISTS hourly_duration text;
ALTER TABLE rides ALTER COLUMN dropoff_location DROP NOT NULL;
ALTER TABLE rides DROP CONSTRAINT IF EXISTS rides_service_details_check;
ALTER TABLE rides ADD CONSTRAINT rides_service_details_check CHECK (
  (hourly_duration IS NULL AND dropoff_location IS NOT NULL)
  OR (hourly_duration IS NOT NULL AND hourly_duration IN ('3', '4', '5', '6', '7', '8+')
      AND dropoff_location IS NULL)
);

COMMIT;
