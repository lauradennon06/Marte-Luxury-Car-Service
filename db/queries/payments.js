import db from "#db/client";

export async function markCardLinkSent(rideId, version) {
  const result = await db.mutateRide(rideId,
    "UPDATE rides SET payment_link_sent_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = $1 AND quote_version = $2 RETURNING *",
    [rideId, version],
  );
  return result.rows[0];
}
