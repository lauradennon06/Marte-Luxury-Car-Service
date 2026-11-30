import client from "#db/client";

// Check if a customer is new (never received SMS opt-in message)
export async function isNewCustomer(phoneNumber) {
  try {
    const result = await client.query(
      "SELECT first_message_sent FROM sms_opt_status WHERE phone_number = $1",
      [phoneNumber],
    );
    return result.rows.length === 0 || !result.rows[0].first_message_sent;
  } catch (error) {
    console.error("❌ Error checking if customer is new:", error.message);
    throw error;
  }
}

// Check if a customer has opted in to receive messages
export async function getSmsPreference(phoneNumber) {
  try {
    const result = await client.query(
      `SELECT opted_in FROM sms_opt_status
       WHERE regexp_replace(regexp_replace(phone_number, '[^0-9]', '', 'g'), '^1([0-9]{10})$', '\\1')
           = regexp_replace(regexp_replace($1, '[^0-9]', '', 'g'), '^1([0-9]{10})$', '\\1')
       ORDER BY updated_at DESC, id DESC LIMIT 1`,
      [phoneNumber],
    );

    // If no record exists, customer hasn't been contacted yet, so they're not opted in yet
    return result.rows[0]?.opted_in ?? null;
  } catch (error) {
    console.error("❌ Error checking opt-in status:", error.message);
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
    console.error("❌ Error marking opt-in message sent:", error.message);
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
    console.error("❌ Error setting opt-in status:", error.message);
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
    console.error("❌ Error logging SMS message:", error.message);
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
    console.error("❌ Error getting SMS message history:", error.message);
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
    console.error("❌ Error getting last customer message:", error.message);
    throw error;
  }
}
