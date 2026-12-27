BEGIN;

SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '15s';

CREATE TABLE sandbox_card_acceptance (
    id uuid PRIMARY KEY,
    ride_id integer NOT NULL REFERENCES rides(id) ON DELETE RESTRICT,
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
    authorization_version text NOT NULL DEFAULT 'sandbox-v1',
    created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    completed_at timestamptz,
    CHECK (state NOT IN ('customer_ready', 'card_pending', 'completed')
           OR square_customer_id IS NOT NULL),
    CHECK ((state = 'completed' AND completed_at IS NOT NULL)
           OR (state <> 'completed' AND completed_at IS NULL))
);

CREATE UNIQUE INDEX sandbox_card_one_active_per_ride
    ON sandbox_card_acceptance (ride_id)
    WHERE state IN ('reserved', 'customer_pending', 'customer_ready',
                    'card_pending', 'reconciliation_required');

CREATE UNIQUE INDEX sandbox_card_one_completed_per_quote
    ON sandbox_card_acceptance (ride_id, quote_version)
    WHERE state = 'completed';

CREATE INDEX sandbox_card_acceptance_ride_history
    ON sandbox_card_acceptance (ride_id, quote_version, created_at DESC);

COMMIT;
