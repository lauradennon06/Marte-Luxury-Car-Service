import { createHash } from "node:crypto";
import client from "#db/client";
import { latestPreference } from "#db/queries/smsOptStatus";
import { rideApprovalMessage, rideCompletionMessage } from "#utils/sms";
import { sandboxCards } from "#utils/staging";

// Use the same eligibility rule for the dashboard and the conditional update.
// Non-Sandbox databases need not have the staging acceptance table.
function canComplete(table) {
  const pickup = `(${table}.pickup_date + ${table}.pickup_time) AT TIME ZONE 'America/New_York'`;
  const early = sandboxCards ? ` OR (
    ${table}.square_card_id IS NOT NULL AND EXISTS (
      SELECT 1 FROM sandbox_card_acceptance a
      WHERE a.ride_id = ${table}.id AND a.state = 'completed'
        AND a.square_customer_id = ${table}.square_customer_id
        AND a.quote_version = ${table}.quote_version AND a.quote_amount = ${table}.total_cost
    ))` : "";
  return `${table}.status = 'approved' AND (${pickup} <= CURRENT_TIMESTAMP${early})`;
}

// Create a new ride request
export async function createRide(userId, rideData, quote = null) {
  const {
    first_name,
    last_name,
    phone_number,
    email,
    pickup_location,
    dropoff_location,
    pickup_date,
    pickup_time,
    num_passengers,
    special_requests,
    flight_information,
    sms_disabled = false,
    luggage_count,
    invoice_delivery,
    invoice_email,
  } = rideData;

  const fingerprint = createHash("sha256")
    .update(JSON.stringify([userId, rideData, quote])).digest("hex");
  const result = await client.query(
    `INSERT INTO rides (user_id, first_name, last_name, phone_number, email, pickup_location, dropoff_location, pickup_date, pickup_time, num_passengers, special_requests, flight_information, total_cost, status, sms_disabled, luggage_count, invoice_delivery, invoice_email, vehicle_type, hourly_duration, service_type,
                        sms_consent_at, quote_version, quoted_at, submission_id, submission_hash)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21,
             CASE WHEN $24 THEN now() END, CASE WHEN $14 = 'price_pending' THEN 1 ELSE 0 END,
             CASE WHEN $14 = 'price_pending' THEN now() END, $22, $23)
     ON CONFLICT (submission_id) DO NOTHING
     RETURNING *`,
    [
      userId,
      first_name,
      last_name,
      phone_number,
      email,
      pickup_location,
      dropoff_location,
      pickup_date,
      pickup_time,
      num_passengers,
      special_requests,
      flight_information,
      quote,
      quote === null || sms_disabled ? "pending" : "price_pending",
      sms_disabled,
      luggage_count,
      invoice_delivery,
      invoice_email,
      rideData.vehicle_type,
      rideData.hourly_duration,
      rideData.service_type ?? (rideData.hourly_duration ? "hourly" : "point-to-point"),
      rideData.submission_id,
      fingerprint,
      !sms_disabled && rideData.sms_consent === true,
    ],
  );

  if (result.rows[0]) return result.rows[0];
  // A competing insert may have committed while ON CONFLICT waited. Read it
  // in a new statement, and never replay a different payload or caller.
  const { rows } = await client.query(
    `SELECT *, true AS replayed FROM rides WHERE submission_id = $1 AND submission_hash = $2`,
    [rideData.submission_id, fingerprint],
  );
  return rows[0];
}

// Get all rides for a specific user
export async function getRidesByUserId(userId) {
  const result = await client.query(
    `SELECT * FROM rides WHERE user_id = $1 ORDER BY pickup_date DESC`,
    [userId],
  );

  return result.rows;
}

// Get a single ride by ID
export async function getRideById(rideId) {
  const result = await client.query(
    `SELECT r.*, u.username
     FROM rides r
     LEFT JOIN users u ON r.user_id = u.id
     WHERE r.id = $1`,
    [rideId],
  );

  return result.rows[0];
}

// Get rides by phone number
export async function getRidesByPhoneNumber(phoneNumber) {
  const result = await client.query(
    `SELECT r.*, u.username
     FROM rides r
     LEFT JOIN users u ON r.user_id = u.id
     WHERE r.phone_number = $1
     ORDER BY r.pickup_date DESC`,
    [phoneNumber],
  );

  return result.rows;
}

export async function getUnconfirmedRideIdsByPhone(phoneNumber) {
  const digits = phoneNumber.replace(/\D/g, "");
  const national = digits.length === 11 && digits.startsWith("1") ? digits.slice(1) : digits;
  const numbers = national.length === 10 ? [national, `1${national}`] : [digits];
  const { rows } = await client.query(
    `SELECT id FROM rides
     WHERE regexp_replace(phone_number, '[^0-9]', '', 'g') = ANY($1::text[])
       AND status IN ('pending', 'price_pending')
       AND NOT sms_disabled AND sms_consent_at IS NOT NULL
     ORDER BY id`,
    [numbers],
  );
  return rows.map(row => row.id);
}

// Get all rides (admin view)
export async function getAllRides(filters = {}) {
  let query = `SELECT r.*, u.username, u.company_name, ${canComplete("r")} AS can_complete
               FROM rides r
               LEFT JOIN users u ON r.user_id = u.id
               WHERE 1=1`;
  const params = [];

  // Filter by status if provided
  if (filters.status) {
    params.push(filters.status);
    query += ` AND r.status = $${params.length}`;
  }

  // Filter by paid_status if provided
  if (filters.paid_status) {
    params.push(filters.paid_status);
    query += ` AND r.paid_status = $${params.length}`;
  }

  // Filter by date range if provided
  if (filters.startDate) {
    params.push(filters.startDate);
    query += ` AND r.pickup_date >= $${params.length}`;
  }

  if (filters.endDate) {
    params.push(filters.endDate);
    query += ` AND r.pickup_date <= $${params.length}`;
  }

  query += ` ORDER BY r.pickup_date DESC`;

  const result = await client.query(query, params);
  return result.rows;
}

async function simulateStatusMessage(tx, ride) {
  if (ride.sms_disabled || !ride.sms_consent_at) return;
  const completed = ride.status === "completed";
  await tx.query(
    `INSERT INTO sms_messages (ride_id, phone_number, direction, message_type, body, status)
     SELECT $1, $2, 'outbound', $3, $4, 'simulated'
     WHERE (${latestPreference("$2")}) IS NOT FALSE`,
    [ride.id, ride.phone_number, completed ? "ride_completed" : "booking_confirmed",
      completed ? rideCompletionMessage(ride) : rideApprovalMessage(ride)],
  );
}

// Update ride status (admin only)
export async function updateRideStatus(rideId, status) {
  const validStatuses = [
    "pending",
    "approved",
    "completed",
    "cancelled",
    "price_pending",
    "customer_confirmed",
  ];

  if (!validStatuses.includes(status)) {
    throw new Error(`Invalid status: ${status}`);
  }

  const result = await client.mutateRide(rideId,
    `UPDATE rides 
     SET status = $1, updated_at = CURRENT_TIMESTAMP
     WHERE id = $2 ${status === "completed" ? `AND ${canComplete("rides")}` : ""}
     RETURNING *, ${canComplete("rides")} AS can_complete`,
    [status, rideId],
    { onStatusChange: ["approved", "completed"].includes(status) ? simulateStatusMessage : undefined },
  );

  return result.rows[0];
}

// Compare-and-swap prevents a stale dashboard from replacing a newer quote.
export async function saveQuote(ride, amount) {
  const result = await client.mutateRide(ride.id,
    `UPDATE rides SET total_cost = $1, status = 'price_pending',
       quote_version = quote_version + 1, quoted_at = now(),
       payment_link_sent_at = NULL, updated_at = now()
     WHERE id = $2 AND quote_version = $3 AND status IN ('pending', 'price_pending')
       AND square_card_id IS NULL AND NOT sms_disabled AND sms_consent_at IS NOT NULL
       AND phone_number = $4 AND (${latestPreference("$4")}) IS NOT FALSE
     RETURNING *`,
    [amount, ride.id, ride.quote_version, ride.phone_number],
  );

  return result.rows[0];
}

// Update paid status (admin only)
export async function updatePaidStatus(rideId, paid_status) {
  const validStatuses = ["unpaid", "paid", "partially_paid", "refunded"];

  if (!validStatuses.includes(paid_status)) {
    throw new Error(`Invalid paid status: ${paid_status}`);
  }

  const result = await client.mutateRide(rideId,
    `UPDATE rides 
     SET paid_status = $1, updated_at = CURRENT_TIMESTAMP
     WHERE id = $2
     RETURNING *`,
    [paid_status, rideId],
  );

  return result.rows[0];
}

// Update ride (user can update their own pending rides)
export async function updateRide(rideId, userId, updates) {
  const {
    first_name,
    last_name,
    phone_number,
    email,
    pickup_location,
    dropoff_location,
    pickup_date,
    pickup_time,
    num_passengers,
    special_requests,
  } = updates;

  // Verify ride belongs to user and is still pending
  const rideCheck = await client.query(
    `SELECT * FROM rides WHERE id = $1 AND user_id = $2 AND status = 'pending'`,
    [rideId, userId],
  );

  if (rideCheck.rows.length === 0) {
    throw new Error("Ride not found or cannot be updated");
  }

  const result = await client.mutateRide(rideId,
    `UPDATE rides 
     SET first_name = COALESCE($1, first_name),
         last_name = COALESCE($2, last_name),
         phone_number = COALESCE($3, phone_number),
         email = COALESCE($4, email),
         pickup_location = COALESCE($5, pickup_location),
         dropoff_location = COALESCE($6, dropoff_location),
         pickup_date = COALESCE($7, pickup_date),
         pickup_time = COALESCE($8, pickup_time),
         num_passengers = COALESCE($9, num_passengers),
         special_requests = COALESCE($10, special_requests),
         updated_at = CURRENT_TIMESTAMP
     WHERE id = $11 AND user_id = $12 AND status = 'pending'
     RETURNING *`,
    [
      first_name,
      last_name,
      phone_number,
      email,
      pickup_location,
      dropoff_location,
      pickup_date,
      pickup_time,
      num_passengers,
      special_requests,
      rideId,
      userId,
    ],
  );

  return result.rows[0];
}

// Admin-only ride update (no user_id or status restrictions)
export async function updateRideAdmin(rideId, updates) {
  const {
    first_name,
    last_name,
    phone_number,
    email,
    pickup_location,
    dropoff_location,
    pickup_date,
    pickup_time,
    num_passengers,
    special_requests,
  } = updates;

  // Verify ride exists
  const rideCheck = await client.query(`SELECT * FROM rides WHERE id = $1`, [
    rideId,
  ]);

  if (rideCheck.rows.length === 0) {
    throw new Error("Ride not found");
  }

  const result = await client.mutateRide(rideId,
    `UPDATE rides 
     SET first_name = COALESCE($1, first_name),
         last_name = COALESCE($2, last_name),
         phone_number = COALESCE($3, phone_number),
         email = COALESCE($4, email),
         pickup_location = COALESCE($5, pickup_location),
         dropoff_location = CASE WHEN hourly_duration IS NULL THEN COALESCE($6, dropoff_location) END,
         pickup_date = COALESCE($7, pickup_date),
         pickup_time = COALESCE($8, pickup_time),
         num_passengers = COALESCE($9, num_passengers),
         special_requests = COALESCE($10, special_requests),
         sms_consent_at = CASE WHEN $3 IS NULL OR $3 = phone_number THEN sms_consent_at END,
         quoted_at = CASE WHEN $3 IS NULL OR $3 = phone_number THEN quoted_at END,
         quote_version = CASE WHEN $3 IS NOT NULL AND $3 <> phone_number
                              THEN quote_version + 1 ELSE quote_version END,
         flight_information = NULLIF(COALESCE($12, flight_information), ''),
         vehicle_type = COALESCE($13, vehicle_type),
         luggage_count = COALESCE($14, luggage_count),
         invoice_delivery = COALESCE($15, invoice_delivery),
         invoice_email = CASE WHEN $15::text IS NULL THEN invoice_email ELSE $16 END,
         hourly_duration = CASE WHEN hourly_duration IS NOT NULL THEN COALESCE($17, hourly_duration) END,
         updated_at = CURRENT_TIMESTAMP
     WHERE id = $11
     RETURNING *, ${canComplete("rides")} AS can_complete`,
    [
      first_name,
      last_name,
      phone_number,
      email,
      pickup_location,
      dropoff_location,
      pickup_date,
      pickup_time,
      num_passengers,
      special_requests,
      rideId,
      updates.flight_information?.trim(),
      updates.vehicle_type,
      updates.luggage_count,
      updates.invoice_delivery,
      updates.invoice_email,
      updates.hourly_duration,
    ],
  );

  return result.rows[0];
}

// Delete ride (user can only delete pending rides)
export async function deleteRide(rideId, userId, userRole) {
  let query;
  let params;

  if (userRole === "admin") {
    // Admins can delete any ride
    query = `DELETE FROM rides WHERE id = $1 RETURNING id`;
    params = [rideId];
  } else {
    // Regular users can only delete their own pending rides
    query = `DELETE FROM rides WHERE id = $1 AND user_id = $2 AND status = 'pending' RETURNING id`;
    params = [rideId, userId];
  }

  const result = await client.mutateRide(rideId, query, params, { deleting: true });

  if (result.rows.length === 0) {
    throw new Error("Ride not found or cannot be deleted");
  }

  return result.rows[0];
}

// Get ride statistics (admin dashboard)
export async function getRideStatistics() {
  const result = await client.query(`
    SELECT 
      COUNT(*) as total_rides,
      COUNT(CASE WHEN status = 'pending' THEN 1 END) as pending_rides,
      COUNT(CASE WHEN status = 'approved' THEN 1 END) as approved_rides,
      COUNT(CASE WHEN status = 'completed' THEN 1 END) as completed_rides,
      COUNT(CASE WHEN paid_status = 'unpaid' THEN 1 END) as unpaid_rides,
      SUM(total_cost) as total_revenue
    FROM rides
  `);

  return result.rows[0];
}
