import client from "#db/client";
import { isStaging } from "#utils/staging";

// The argument is a SQL placeholder or column reference, never customer input.
export function latestPreference(phone) {
  return `SELECT opted_in FROM sms_opt_status
          WHERE regexp_replace(regexp_replace(phone_number, '[^0-9]', '', 'g'), '^1([0-9]{10})$', '\\1')
              = regexp_replace(regexp_replace(${phone}, '[^0-9]', '', 'g'), '^1([0-9]{10})$', '\\1')
          ORDER BY updated_at DESC, id DESC LIMIT 1`;
}

export function simulateQuote(ride) {
  return simulateMessage(ride, "quote", `Your ride subtotal is $${ride.total_cost}. Review your quote using the secure link.`);
}

export async function simulateMessage(ride, type, preview, recipient = ride.phone_number) {
  if (!isStaging) throw new Error("Simulation is staging only.");
  const version = type === "quote" ? ride.quote_version : null;
  const result = await client.query(
    `INSERT INTO sms_messages (ride_id, phone_number, direction, message_type, body, status, quote_version)
     SELECT id, $2, 'outbound', $3, $4, 'simulated', $5 FROM rides
     WHERE id = $1 AND NOT sms_disabled AND sms_consent_at IS NOT NULL
       AND phone_number = $6 AND (${latestPreference("$6")}) IS NOT FALSE
       AND ($3::text <> 'day_before_confirmation' OR status = 'approved')
       AND ($5::integer IS NULL OR
         (quote_version = $5 AND status = 'price_pending' AND square_card_id IS NULL
          AND quoted_at > now() - interval '7 days'))
     ON CONFLICT (ride_id, quote_version) DO NOTHING RETURNING id`,
    [ride.id, recipient, type, preview, version, ride.phone_number],
  );
  if (type === "day_before_confirmation") return result.rowCount === 1;
  if (!result.rowCount && (version == null || !(await hasSimulatedQuote(ride)))) {
    throw new Error("Message no longer eligible.");
  }
}

export async function hasSimulatedQuote(ride) {
  if (!isStaging) throw new Error("Simulation is staging only.");
  const result = await client.query(
    `SELECT 1 FROM sms_messages WHERE ride_id = $1 AND quote_version = $2
       AND message_type = 'quote' AND status = 'simulated'`,
    [ride.id, ride.quote_version],
  );
  return result.rowCount > 0;
}

export async function listSimulatedMessages() {
  if (!isStaging) throw new Error("Simulation is staging only.");
  const { rows } = await client.query(
    `SELECT m.id, m.ride_id, m.message_type, m.body AS preview, m.created_at,
            right(regexp_replace(m.phone_number, '[^0-9]', '', 'g'), 4) AS last_four,
            m.quote_version,
            CASE WHEN m.quote_version IS NULL THEN 'simulated'
                 WHEN m.quote_version <> r.quote_version THEN 'superseded'
                 WHEN r.status <> 'price_pending' OR r.square_card_id IS NOT NULL
                      OR r.sms_disabled OR r.sms_consent_at IS NULL
                      OR (${latestPreference("r.phone_number")}) IS FALSE THEN 'closed'
                 WHEN r.quoted_at <= now() - interval '7 days' THEN 'expired'
                 ELSE 'simulated' END AS status
     FROM sms_messages m JOIN rides r ON r.id = m.ride_id
     WHERE m.status = 'simulated' AND m.direction = 'outbound'
     ORDER BY m.id DESC`,
  );
  return rows;
}

// Check if a customer is new (never received SMS opt-in message)
export async function isNewCustomer(phoneNumber) {
  try {
    const result = await client.query(
      "SELECT first_message_sent FROM sms_opt_status WHERE phone_number = $1",
      [phoneNumber],
    );
    return result.rows.length === 0 || !result.rows[0].first_message_sent;
  } catch (error) {
    console.error("❌ Error checking if customer is new.");
    throw error;
  }
}

// Check if a customer has opted in to receive messages
export async function getSmsPreference(phoneNumber) {
  try {
    const result = await client.query(
      latestPreference("$1"),
      [phoneNumber],
    );

    // If no record exists, customer hasn't been contacted yet, so they're not opted in yet
    return result.rows[0]?.opted_in ?? null;
  } catch (error) {
    console.error("❌ Error checking opt-in status.");
    throw error;
  }
}

export async function isOptedIn(phoneNumber) {
  return (await getSmsPreference(phoneNumber)) === true;
}

// Mark customer as having received the initial opt-in message
export async function markOptInMessageSent(phoneNumber) {
  try {
    const result = await client.query(
      `INSERT INTO sms_opt_status (phone_number, opted_in, first_message_sent)
       VALUES ($1, true, true)
       ON CONFLICT (phone_number)
       DO UPDATE SET first_message_sent = true, updated_at = CURRENT_TIMESTAMP
       RETURNING *`,
      [phoneNumber],
    );
    return result.rows[0];
  } catch (error) {
    console.error("❌ Error marking opt-in message sent.");
    throw error;
  }
}

// Set opt-in status (for OPT IN / OPT OUT commands)
export async function setOptInStatus(phoneNumber, optedIn) {
  try {
    const result = await client.query(
      `INSERT INTO sms_opt_status (phone_number, opted_in, first_message_sent)
       VALUES ($1, $2, true)
       ON CONFLICT (phone_number)
       DO UPDATE SET opted_in = $2, updated_at = CURRENT_TIMESTAMP
       RETURNING *`,
      [phoneNumber, optedIn],
    );
    return result.rows[0];
  } catch (error) {
    console.error("❌ Error setting opt-in status.");
    throw error;
  }
}

// Log SMS message (inbound or outbound)
export async function logSMSMessage(
  phoneNumber,
  direction,
  body,
  messageType = null,
  rideId = null,
  twimlioSid = null,
) {
  try {
    const result = await client.query(
      `INSERT INTO sms_messages (phone_number, ride_id, direction, message_type, body, twilio_sid)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING *`,
      [phoneNumber, rideId, direction, messageType, body, twimlioSid],
    );
    return result.rows[0];
  } catch (error) {
    console.error("❌ Error logging SMS message.");
    throw error;
  }
}

// Get all SMS messages for a phone number
export async function getSMSMessageHistory(phoneNumber, limit = 50) {
  try {
    const result = await client.query(
      `SELECT * FROM sms_messages
       WHERE phone_number = $1
       ORDER BY created_at DESC
       LIMIT $2`,
      [phoneNumber, limit],
    );
    return result.rows;
  } catch (error) {
    console.error("❌ Error getting SMS message history.");
    throw error;
  }
}

// Get last SMS message from customer
export async function getLastCustomerMessage(phoneNumber) {
  try {
    const result = await client.query(
      `SELECT * FROM sms_messages
       WHERE phone_number = $1 AND direction = 'inbound'
       ORDER BY created_at DESC
       LIMIT 1`,
      [phoneNumber],
    );
    return result.rows.length > 0 ? result.rows[0] : null;
  } catch (error) {
    console.error("❌ Error getting last customer message.");
    throw error;
  }
}
