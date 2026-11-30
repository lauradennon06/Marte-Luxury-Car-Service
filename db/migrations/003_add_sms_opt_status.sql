-- Create SMS opt status tracking table
CREATE TABLE IF NOT EXISTS sms_opt_status (
  id serial PRIMARY KEY,
  phone_number text NOT NULL UNIQUE,
  opted_in boolean DEFAULT true,
  first_message_sent boolean DEFAULT false,
  created_at timestamp DEFAULT CURRENT_TIMESTAMP,
  updated_at timestamp DEFAULT CURRENT_TIMESTAMP
);

-- Create index for quick lookups by phone number
CREATE INDEX IF NOT EXISTS idx_sms_opt_status_phone ON sms_opt_status(phone_number);

-- Create SMS message log table to track all SMS communications
CREATE TABLE IF NOT EXISTS sms_messages (
  id serial PRIMARY KEY,
  phone_number text NOT NULL,
  ride_id integer REFERENCES rides(id) ON DELETE SET NULL,
  direction text NOT NULL,
  message_type text,
  body text NOT NULL,
  status text DEFAULT 'sent',
  twilio_sid text,
  created_at timestamp DEFAULT CURRENT_TIMESTAMP
);

-- Create index for quick lookups by phone number and direction
CREATE INDEX IF NOT EXISTS idx_sms_messages_phone ON sms_messages(phone_number);
CREATE INDEX IF NOT EXISTS idx_sms_messages_direction ON sms_messages(direction);
