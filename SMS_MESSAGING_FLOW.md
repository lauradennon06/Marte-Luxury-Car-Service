# Marte Luxury Car Service - SMS Messaging Flow Documentation

## Overview

This document outlines the SMS messaging system for Marte Luxury Car Service, which uses Twilio to send and receive SMS messages related to ride requests and opt-in/opt-out preferences.

## Customer Journey & SMS Flows

### 1. NEW CUSTOMER FLOW (First-time requestor)

When a new phone number submits a ride request:

1. **Opt-In Notification (Message 1)**
   - Text: "You've opted in to receive ride updates and booking confirmations from Marte Luxury Car Service. To opt out at any time, reply OPT OUT."
   - Type: `opt_in_notification`
   - Purpose: Informs customer they're in the system and explains how to opt out

2. **Ride Confirmation (Message 2)**
   - Text: "Thank you for requesting your ride with Marte Luxury Car Service. Your request has been received, and you will receive a quote for the ride shortly. For assistance, call 914-906-5308 or email info@martecarservice.com. To cancel this request, reply DECLINE."
   - Type: `ride_confirmation`
   - Purpose: Confirms ride request was received

**Flow Diagram:**
```
New Phone Number Submits Ride
         ↓
Check if customer is new
         ↓
YES → Send Opt-In Message
         ↓
Send Ride Confirmation Message
         ↓
Mark customer as "opted in" in database
         ↓
Admin receives ride request notification
```

### 2. RETURNING CUSTOMER FLOW (Existing customer)

When an existing phone number (that has already received the opt-in message) submits a new ride request:

1. **Ride Confirmation (Message 1 only)**
   - Text: "Thank you for requesting your ride with Marte Luxury Car Service. Your request has been received, and you will receive a quote for the ride shortly. For assistance, call 914-906-5308 or email info@martecarservice.com. To cancel this request, reply DECLINE."
   - Type: `ride_confirmation`
   - Purpose: Confirms ride request was received

**Flow Diagram:**
```
Existing Phone Number Submits Ride
         ↓
Check if customer is new
         ↓
NO → Send ONLY Ride Confirmation Message
         ↓
Admin receives ride request notification
```

---

## Customer-Initiated SMS Commands

### 1. OPT OUT Command

**When Customer Sends:** "OPT OUT" (case-insensitive)

**System Actions:**
1. Log the inbound message in `sms_messages` table
2. Update `sms_opt_status` table to set `opted_in = false`
3. Send opt-out confirmation SMS

**Customer Receives:**
```
You've opted out of Marte Luxury Car Service messages. 
You will no longer receive updates about any rides you may 
have booked.

To opt back in at any time and resume receiving messages, 
reply OPT IN.
```

**Database Changes:**
- `sms_opt_status.opted_in` → `false`
- `sms_opt_status.updated_at` → current timestamp

---

### 2. OPT IN Command

**When Customer Sends:** "OPT IN" (case-insensitive)

**System Actions:**
1. Log the inbound message in `sms_messages` table
2. Update `sms_opt_status` table to set `opted_in = true`
3. Send opt-in confirmation SMS

**Customer Receives:**
```
Welcome back! You've opted in to receive Marte Luxury Car 
Service messages. You'll now receive updates about your rides 
and bookings.

To opt out at any time, reply OPT OUT.
```

**Database Changes:**
- `sms_opt_status.opted_in` → `true`
- `sms_opt_status.updated_at` → current timestamp

---

### 3. DECLINE Command

**When Customer Sends:** "DECLINE" (case-insensitive)

**System Actions:**
1. Log the inbound message in `sms_messages` table
2. Query unconfirmed rides matching the customer's phone number
3. Send notification to admin about the decline
4. Send decline confirmation to customer

**Customer Receives:**
```
Your request has been declined. If you have any questions, 
please contact us at 914-906-5308 or info@martecarservice.com.
```

**Admin Receives:**
```
Customer [phone] replied DECLINE to withdraw their ride request. 
Unconfirmed ride IDs: [ride_id_1], [ride_id_2]. 
Please review and cancel the correct request in the admin 
dashboard. No ride was cancelled automatically.
```

**Purpose:** Allows customers to cancel ride requests while in the booking process

---

## Database Schema

### `sms_opt_status` Table

Tracks SMS opt-in/opt-out preferences for each phone number.

```sql
CREATE TABLE sms_opt_status (
  id serial PRIMARY KEY,
  phone_number text NOT NULL UNIQUE,
  opted_in boolean DEFAULT true,
  first_message_sent boolean DEFAULT false,
  created_at timestamp DEFAULT CURRENT_TIMESTAMP,
  updated_at timestamp DEFAULT CURRENT_TIMESTAMP
);
```

**Key Fields:**
- `phone_number`: Customer's phone number (unique identifier)
- `opted_in`: Whether customer has opted in (`true` = opted in, `false` = opted out)
- `first_message_sent`: Whether the initial opt-in notification was sent
  - `false` = new customer (needs opt-in message)
  - `true` = returning customer (skip opt-in message)

---

### `sms_messages` Table

Logs all SMS sent and received for auditing and debugging.

```sql
CREATE TABLE sms_messages (
  id serial PRIMARY KEY,
  phone_number text NOT NULL,
  ride_id integer REFERENCES rides(id) ON DELETE SET NULL,
  direction text NOT NULL,  -- 'inbound' or 'outbound'
  message_type text,        -- 'opt_in_notification', 'ride_confirmation', 'decline', etc.
  body text NOT NULL,
  status text DEFAULT 'sent',
  twilio_sid text,          -- Twilio message ID for tracking
  created_at timestamp DEFAULT CURRENT_TIMESTAMP
);
```

**Message Types:**
- `opt_in_notification`: Initial opt-in message to new customers
- `ride_confirmation`: Confirmation that ride request was received
- `opt_out_confirmation`: Confirmation that customer opted out
- `opt_in_confirmation`: Confirmation that customer opted back in
- `customer_reply`: Customer's inbound message
- And other system messages...

---

## Code Implementation

### Key Functions

#### In `db/queries/smsOptStatus.js`:

1. **`isNewCustomer(phoneNumber)`**
   - Returns `true` if customer hasn't received initial opt-in message
   - Used to determine if we should send opt-in notification

2. **`isOptedIn(phoneNumber)`**
   - Returns `true` if customer has opted in
   - Used to determine if we should send any SMS at all

3. **`markOptInMessageSent(phoneNumber)`**
   - Records that the opt-in message was sent to this customer
   - Ensures they won't receive it again on future ride requests

4. **`setOptInStatus(phoneNumber, optedIn)`**
   - Updates the opt-in/opt-out status for a customer
   - Used for OPT IN and OPT OUT commands

5. **`logSMSMessage(...)`**
   - Records all SMS sent and received in the database
   - Provides audit trail for compliance

#### In `utils/sms.js`:

1. **`sendRideConfirmationToCustomer(customerPhone, rideDetails)`**
   - Checks if customer is new
   - Sends opt-in message if new, then confirmation
   - Sends only confirmation if returning customer

2. **`sendOptOutConfirmationSMS(customerPhone)`**
   - Sends opt-out confirmation message

3. **`sendOptInConfirmationSMS(customerPhone)`**
   - Sends opt-in confirmation message

#### In `api/webhooks.js`:

1. **POST `/webhooks/twilio/sms`**
   - Receives incoming SMS from Twilio
   - Parses commands: OPT OUT, OPT IN, DECLINE
   - Updates database and sends confirmation messages
   - Sends admin notifications for DECLINE requests

---

## Integration Points

### Ride Request Creation (POST /rides)

When a customer submits a new ride request:

```javascript
// In POST /rides endpoint
try {
  const ride = await createRide(userId, { ... });

  // Send SMS notifications
  await sendRideConfirmationToCustomer(phone_number, ride);
  
  // This function now handles:
  // - Checking if customer is new
  // - Sending opt-in message if new
  // - Sending confirmation message
  // - Logging all messages to database
  
} catch (smsError) {
  console.error("SMS notification error:", smsError.message);
}
```

### Twilio Webhook Configuration

Your Twilio phone number must be configured to send incoming SMS to:

```
POST https://your-domain.com/webhooks/twilio/sms
```

This webhook:
1. Receives incoming SMS from Twilio
2. Parses customer commands (OPT OUT, OPT IN, DECLINE)
3. Updates database
4. Sends confirmation messages
5. Notifies admin for DECLINE requests

---

## Testing the Implementation

### Test Case 1: New Customer
```
1. Submit ride request with new phone number (not in database)
2. Should receive 2 SMS:
   - Opt-in notification
   - Ride confirmation
3. Check database:
   - sms_opt_status.first_message_sent should be true
   - sms_opt_status.opted_in should be true
   - 2 messages in sms_messages table
```

### Test Case 2: Returning Customer
```
1. Submit ride request with same phone number
2. Should receive 1 SMS:
   - Ride confirmation only (no opt-in)
3. Check database:
   - No new record created in sms_opt_status
   - 1 new message in sms_messages table
```

### Test Case 3: Opt Out
```
1. Customer sends "OPT OUT"
2. Customer receives opt-out confirmation
3. Check database:
   - sms_opt_status.opted_in should be false
   - Inbound and outbound messages logged
```

### Test Case 4: Opt In
```
1. Customer sends "OPT IN"
2. Customer receives opt-in confirmation
3. Check database:
   - sms_opt_status.opted_in should be true
   - Inbound and outbound messages logged
```

### Test Case 5: Decline Booking
```
1. Customer sends "DECLINE"
2. Customer receives decline confirmation
3. Admin receives notification with ride IDs
4. Check database:
   - Inbound and outbound messages logged
```

---

## Important Notes

1. **Phone Number Format**: All phone numbers are automatically converted to E.164 format (+1XXXXXXXXXX) by the SMS utility functions.

2. **Case Insensitivity**: Commands (OPT OUT, OPT IN, DECLINE) are converted to uppercase before comparison, so they work regardless of how the customer types them.

3. **Message Logging**: All SMS sent and received are logged to the database with Twilio message SIDs for audit trails and debugging.

4. **Idempotency**: Multiple OPT OUT or OPT IN commands from the same customer are safe - they just update the status and resend confirmation.

5. **Admin Notifications**: Only DECLINE commands trigger admin notifications. OPT OUT/OPT IN are handled automatically.

6. **Migration Required**: Run the database migration to create the new tables:
   ```bash
   npm run db:reset
   ```

---

## Troubleshooting

### No SMS received by customer
- Check `.env` file has `TWILIO_ACCOUNT_SID`, `TWILIO_API_KEY_SID`, `TWILIO_API_KEY_SECRET`, and `TWILIO_PHONE_NUMBER`
- Check webhook-debug.log for errors
- Verify phone number is in E.164 format

### Customer not recognized as new
- Check `sms_opt_status` table for existing records
- Verify `first_message_sent` column is set correctly
- Check phone number formatting (must be exact match)

### DECLINE command not reaching admin
- Verify `ADMIN_PHONE_NUMBER` is set in `.env`
- Check webhook-debug.log for errors
- Confirm Twilio webhook URL is configured correctly

### Commands not being recognized
- Commands are case-insensitive but converted to uppercase
- Ensure no typos: "OPT OUT", "OPT IN", "DECLINE"
- Check sms_messages table for the exact text received
