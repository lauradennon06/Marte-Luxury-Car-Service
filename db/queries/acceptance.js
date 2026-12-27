import { randomUUID } from "node:crypto";
import db from "#db/client";
import { latestPreference } from "#db/queries/smsOptStatus";
import { acceptsCard, matchesQuote } from "#utils/cardLink";
import { acceptanceTable, isStaging } from "#utils/staging";
import { sendCardOnFileConfirmationToAdmin } from "#utils/sms";

export async function pendingAcceptances() {
  const { rows } = await db.query(
    `SELECT id, ride_id, quote_version, state, square_customer_id IS NULL AS needs_customer
     FROM ${acceptanceTable}
     WHERE state NOT IN ('completed', 'failed') ORDER BY created_at`,
  );
  return rows;
}

export async function pendingOperation(id) {
  const { rows } = await db.query(
    `SELECT *, (state = 'reconciliation_required' OR updated_at < now() - interval '90 seconds')
       AS recoverable FROM ${acceptanceTable} WHERE id = $1 AND state NOT IN ('completed', 'failed')`,
    [id],
  );
  return rows[0];
}

export async function acceptanceResult(link) {
  const { rows } = await db.query(
    `SELECT state FROM ${acceptanceTable}
     WHERE ride_id = $1 AND quote_version = $2 AND quote_amount = $3 AND state <> 'failed'`,
    [link.rideId, link.version, link.amount],
  );
  return rows.some(op => op.state === "completed") ? "completed" : rows.length ? "processing" : "unconfirmed";
}

export function reserve(link) {
  return db.transaction(async client => {
    const ride = await db.lockRide(client, link.rideId);
    if (!acceptsCard(ride) || !matchesQuote(link, ride) || link.exp * 1000 <= Date.now()) return null;
    const existing = await client.query(
      `SELECT 1 FROM ${acceptanceTable} WHERE ride_id = $1 AND quote_version = $2
       AND state <> 'failed' LIMIT 1 FOR UPDATE`, [ride.id, link.version],
    );
    if (existing.rowCount) return null;
    const { rows } = await client.query(
      `INSERT INTO ${acceptanceTable}
        (id, ride_id, quote_version, quote_amount, customer_idempotency_key, card_idempotency_key, square_customer_id)
       VALUES ($1, $2, $3, $4, $5, $6,
         (SELECT square_customer_id FROM ${acceptanceTable}
          WHERE ride_id = $2 AND quote_version = $3 AND state = 'failed' AND square_customer_id IS NOT NULL
          ORDER BY created_at DESC LIMIT 1))
       ON CONFLICT DO NOTHING RETURNING *`,
      [randomUUID(), ride.id, ride.quote_version, ride.total_cost, randomUUID(), randomUUID()],
    );
    return rows[0];
  });
}

// Never advance a stale worker after an administrator has interrupted its attempt.
export function advance(op, state, customerId = null) {
  return db.transaction(async client => {
    const ride = await db.lockRide(client, op.ride_id);
    if (state === "card_pending" && (!acceptsCard(ride) ||
        ride.quote_version !== op.quote_version || ride.total_cost !== op.quote_amount)) {
      state = "failed";
    }
    const { rows } = await client.query(
      `UPDATE ${acceptanceTable} SET state = $1, updated_at = now(),
         square_customer_id = COALESCE($2, square_customer_id)
       WHERE id = $3 AND ride_id = $4 AND state = $5 RETURNING *`,
      [state, customerId, op.id, op.ride_id, op.state],
    );
    return rows[0];
  });
}

export async function finalize(op, card) {
  if (!op.square_customer_id || !card?.id || card.enabled !== true ||
      card.customerId !== op.square_customer_id || card.referenceId !== op.id ||
      !["card_pending", "reconciliation_required"].includes(op.state)) {
    throw new Error("Unverified Square card");
  }
  const accepted = await db.transaction(async client => {
    const ride = await db.lockRide(client, op.ride_id);
    const { rows: [current] } = await client.query(
      `SELECT * FROM ${acceptanceTable} WHERE id = $1 AND ride_id = $2 FOR UPDATE`,
      [op.id, op.ride_id],
    );
    if (!current || current.square_customer_id !== card.customerId) throw new Error("Acceptance changed");
    if (current.state === "completed" && ride.square_card_id === card.id) return;
    if (!["card_pending", "reconciliation_required"].includes(current.state)) throw new Error("Acceptance closed");
    const result = await client.query(
      `UPDATE rides SET square_customer_id = $1, square_card_id = $2, card_brand = $3,
         card_last4 = $4, card_consent_at = $5::timestamptz AT TIME ZONE 'UTC',
         status = 'customer_confirmed', updated_at = now()
       WHERE id = $6 AND status = 'price_pending' AND paid_status = 'unpaid'
         AND square_card_id IS NULL AND square_customer_id IS NULL
         AND quote_version = $7 AND total_cost = $8`,
      [card.customerId, card.id, card.cardBrand, /^\d{4}$/.test(card.last4) ? card.last4 : null,
        current.card_authorized_at, ride.id, current.quote_version, current.quote_amount],
    );
    if (result.rowCount !== 1) throw new Error("Reserved quote changed");
    await client.query(
      `UPDATE ${acceptanceTable} SET state = 'completed', completed_at = now(), updated_at = now()
       WHERE id = $1`, [op.id],
    );
    if (!isStaging) return ride;
    // Acceptance notices are not quote deliveries. Leave sms_messages.quote_version NULL.
    await client.query(
      `INSERT INTO sms_messages (ride_id, phone_number, direction, message_type, body, status)
       VALUES ($1, 'sandbox-admin', 'outbound', 'admin_card_saved', $2, 'simulated')`,
      [ride.id, `Quote $${current.quote_amount} accepted. Sandbox card saved. Awaiting admin approval.`],
    );
    if (!ride.sms_disabled && ride.sms_consent_at) {
      await client.query(
        `INSERT INTO sms_messages (ride_id, phone_number, direction, message_type, body, status)
         SELECT $1, $2, 'outbound', 'quote_accepted', $3, 'simulated'
         WHERE (${latestPreference("$2")}) IS NOT FALSE`,
        [ride.id, ride.phone_number, `Quote $${current.quote_amount} accepted. No payment collected. Awaiting final approval.`],
      );
    }
  });
  // Only the transaction that completed the operation may notify the administrator.
  if (accepted && process.env.ADMIN_PHONE_NUMBER) {
    try {
      await sendCardOnFileConfirmationToAdmin(process.env.ADMIN_PHONE_NUMBER, accepted);
    } catch {
      console.error("Card stored; administrator notification failed.");
    }
  }
}
