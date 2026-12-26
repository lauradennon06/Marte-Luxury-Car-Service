BEGIN;

ALTER TABLE rides ADD COLUMN IF NOT EXISTS service_type text NOT NULL DEFAULT 'point-to-point';
UPDATE rides SET service_type = 'hourly' WHERE hourly_duration IS NOT NULL AND service_type <> 'hourly';
ALTER TABLE rides DROP CONSTRAINT IF EXISTS rides_service_type_check;
ALTER TABLE rides ADD CONSTRAINT rides_service_type_check CHECK (
  (service_type IN ('point-to-point', 'airport-transfer') AND hourly_duration IS NULL)
  OR (service_type = 'hourly' AND hourly_duration IS NOT NULL)
);

COMMIT;
