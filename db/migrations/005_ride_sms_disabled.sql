ALTER TABLE rides ADD COLUMN IF NOT EXISTS sms_disabled boolean NOT NULL DEFAULT false;
