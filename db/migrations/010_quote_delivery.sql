BEGIN;

ALTER TABLE rides
  ADD COLUMN sms_consent_at timestamptz,
  ADD COLUMN quote_version integer NOT NULL DEFAULT 0,
  ADD COLUMN quoted_at timestamptz;

ALTER TABLE sms_messages
  ADD COLUMN quote_version integer,
  ADD CONSTRAINT one_message_per_quote UNIQUE (ride_id, quote_version);

COMMIT;
