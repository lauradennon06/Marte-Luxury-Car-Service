-- Fresh production database only. Run with the verified direct connection
-- and stop-on-error procedure in production-setup.md, never via db:reset.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '15s';

DO $guard$
BEGIN
  IF current_database() <> 'neondb'
     OR current_schema() IS DISTINCT FROM 'public'
     OR current_setting('neon.endpoint_id', true) IS DISTINCT FROM 'ep-tiny-moon-bm1e3r19'
     OR current_setting('neon.branch_id', true) IS DISTINCT FROM 'br-bold-block-bm2csgrc'
  THEN
    RAISE EXCEPTION 'Production database identity not verified';
  END IF;

  -- Accept an empty schema or exactly the verified pair of Neon default ACLs.
  -- Keep every dependency in the count, even if it is not a matching ACL.
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_depend d
    LEFT JOIN pg_catalog.pg_default_acl a
      ON d.classid = 'pg_catalog.pg_default_acl'::regclass
     AND d.objid = a.oid AND d.objsubid = 0
     AND d.deptype = 'a' AND d.refobjsubid = 0
     AND a.defaclnamespace = d.refobjid
     AND a.defaclrole = pg_catalog.to_regrole('cloud_admin')
     AND a.defaclrole <> current_user::regrole
     AND NOT EXISTS (
       SELECT 1 FROM pg_catalog.pg_depend ext
       WHERE ext.classid = d.classid AND ext.objid = d.objid
         AND ext.refclassid = 'pg_catalog.pg_extension'::regclass
     )
     AND (
       SELECT bool_and(g.grantor = a.defaclrole
                       AND g.grantee = pg_catalog.to_regrole('neon_superuser')
                       AND g.is_grantable)
          AND array_agg(g.privilege_type ORDER BY g.privilege_type COLLATE "C") =
            CASE a.defaclobjtype
              WHEN 'r' THEN ARRAY['DELETE','INSERT','MAINTAIN','SELECT','TRUNCATE','UPDATE']
              WHEN 'S' THEN ARRAY['SELECT','UPDATE','USAGE']
            END
       FROM pg_catalog.aclexplode(a.defaclacl) g
     )
    WHERE d.refclassid = 'pg_catalog.pg_namespace'::regclass
      AND d.refobjid = 'public'::regnamespace
    HAVING count(*) > 0 AND (count(*) <> 2 OR count(DISTINCT a.defaclobjtype) <> 2)
  ) THEN
    RAISE EXCEPTION 'Unexpected public schema objects or default privileges';
  END IF;
END
$guard$;

SET LOCAL search_path = public, pg_temp;

CREATE TABLE public.users (
  id serial PRIMARY KEY,
  username text NOT NULL UNIQUE,
  email text NOT NULL UNIQUE,
  password text NOT NULL,
  phone_number text NOT NULL,
  account_type text NOT NULL DEFAULT 'individual',
  role text NOT NULL DEFAULT 'user',
  company_name text,
  is_active boolean DEFAULT true,
  created_at timestamp DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE public.rides (
  id serial PRIMARY KEY,
  user_id integer REFERENCES public.users(id) ON DELETE CASCADE,
  first_name text NOT NULL,
  last_name text NOT NULL,
  phone_number text NOT NULL,
  email text,
  pickup_location text NOT NULL,
  dropoff_location text,
  pickup_date date NOT NULL,
  pickup_time time NOT NULL,
  num_passengers integer NOT NULL,
  special_requests text,
  status text DEFAULT 'pending',
  paid_status text DEFAULT 'unpaid',
  total_cost numeric(10, 2),
  notes text,
  square_customer_id text,
  square_card_id text,
  card_brand text,
  card_last4 text,
  card_consent_at timestamp,
  payment_link_sent_at timestamp,
  created_at timestamp DEFAULT CURRENT_TIMESTAMP,
  updated_at timestamp DEFAULT CURRENT_TIMESTAMP,
  flight_information varchar(200),
  sms_disabled boolean NOT NULL DEFAULT false,
  luggage_count integer CHECK (luggage_count >= 0),
  invoice_delivery text CHECK (invoice_delivery IN ('text', 'email')),
  invoice_email text CHECK (
    CASE WHEN invoice_delivery = 'email'
      THEN invoice_email IS NOT NULL AND length(trim(invoice_email)) > 0
      ELSE invoice_email IS NULL
    END
  ),
  vehicle_type text,
  hourly_duration text,
  service_type text NOT NULL DEFAULT 'point-to-point',
  sms_consent_at timestamptz,
  quote_version integer NOT NULL DEFAULT 0,
  quoted_at timestamptz,
  submission_id uuid UNIQUE,
  submission_hash text,
  CONSTRAINT rides_service_details_check CHECK (
    (hourly_duration IS NULL AND dropoff_location IS NOT NULL)
    OR (hourly_duration IS NOT NULL AND hourly_duration IN ('3', '4', '5', '6', '7', '8+')
        AND dropoff_location IS NULL)
  ),
  CONSTRAINT rides_service_type_check CHECK (
    (service_type IN ('point-to-point', 'airport-transfer') AND hourly_duration IS NULL)
    OR (service_type = 'hourly' AND hourly_duration IS NOT NULL)
  )
);

CREATE TABLE public.sms_opt_status (
  id serial PRIMARY KEY,
  phone_number text NOT NULL UNIQUE,
  opted_in boolean DEFAULT true,
  first_message_sent boolean DEFAULT false,
  created_at timestamp DEFAULT CURRENT_TIMESTAMP,
  updated_at timestamp DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX idx_sms_opt_status_phone ON public.sms_opt_status(phone_number);

CREATE TABLE public.sms_messages (
  id serial PRIMARY KEY,
  phone_number text NOT NULL,
  ride_id integer REFERENCES public.rides(id) ON DELETE SET NULL,
  direction text NOT NULL,
  message_type text,
  body text NOT NULL,
  status text DEFAULT 'sent',
  twilio_sid text,
  created_at timestamp DEFAULT CURRENT_TIMESTAMP,
  quote_version integer,
  CONSTRAINT one_message_per_quote UNIQUE (ride_id, quote_version)
);

CREATE INDEX idx_sms_messages_phone ON public.sms_messages(phone_number);
CREATE INDEX idx_sms_messages_direction ON public.sms_messages(direction);

CREATE TABLE public.card_acceptance (
  id uuid PRIMARY KEY,
  ride_id integer NOT NULL REFERENCES public.rides(id) ON DELETE RESTRICT,
  quote_version integer NOT NULL CHECK (quote_version > 0),
  quote_amount numeric(10, 2) NOT NULL CHECK (quote_amount > 0),
  customer_idempotency_key uuid NOT NULL UNIQUE,
  card_idempotency_key uuid NOT NULL UNIQUE,
  square_customer_id text,
  state text NOT NULL DEFAULT 'reserved'
    CHECK (state IN ('reserved', 'customer_pending', 'customer_ready',
                     'card_pending', 'reconciliation_required', 'completed', 'failed')),
  quote_accepted_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  card_authorized_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  authorization_version text NOT NULL DEFAULT 'production-v1',
  created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  completed_at timestamptz,
  CHECK (state NOT IN ('customer_ready', 'card_pending', 'completed')
         OR square_customer_id IS NOT NULL),
  CHECK ((state = 'completed' AND completed_at IS NOT NULL)
         OR (state <> 'completed' AND completed_at IS NULL))
);

CREATE UNIQUE INDEX card_one_active_per_ride
  ON public.card_acceptance (ride_id)
  WHERE state IN ('reserved', 'customer_pending', 'customer_ready',
                  'card_pending', 'reconciliation_required');

CREATE UNIQUE INDEX card_one_completed_per_quote
  ON public.card_acceptance (ride_id, quote_version)
  WHERE state = 'completed';

CREATE INDEX card_acceptance_ride_history
  ON public.card_acceptance (ride_id, quote_version, created_at DESC);

COMMIT;
