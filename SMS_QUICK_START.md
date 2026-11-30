# SMS Implementation - Quick Start Guide

## Overview
Marte Luxury Car Service now has a fully differentiated SMS messaging flow for:
- **New Customers**: Receive opt-in notification + ride confirmation (2 messages)
- **Returning Customers**: Receive ride confirmation only (1 message)
- **Opt-Out/Opt-In Management**: Customers can reply OPT OUT or OPT IN
- **Booking Decline**: Customers can reply DECLINE during booking process

---

## Setup Checklist

### Step 1: Run Database Migration ✅
```bash
cd back-end/backend
psql -d martedb -v ON_ERROR_STOP=1 --single-transaction -f db/migrations/003_add_sms_opt_status.sql
```

This creates:
- `sms_opt_status` table - tracks opt-in/opt-out status per phone
- `sms_messages` table - audit log of all SMS sent/received

### Step 2: Verify Environment Variables ✅
Check `.env` has these Twilio settings:
```
TWILIO_ACCOUNT_SID=AC...
TWILIO_API_KEY_SID=SK...
TWILIO_API_KEY_SECRET=...
TWILIO_PHONE_NUMBER=+1...
ADMIN_PHONE_NUMBER=+1914...
```

### Step 3: Confirm Twilio Webhook Configuration ✅
The Messaging Service uses **Defer to sender's webhook**. On the Marte phone number, open **Messaging configuration → Handling for incoming messages**. Set the **primary webhook URL**, select **POST**, and save. This is not the outbound delivery status callback.

- **Local testing:** Keep the backend and `ngrok http 3000` running in separate terminals. Use ngrok's HTTPS forwarding address followed by `/webhooks/twilio/sms`. If the forwarding address changes, update Twilio.
- [ ] **Before going live:** Replace the ngrok URL with `https://<deployed-backend-host>/webhooks/twilio/sms`, using the actual backend hostname, not the frontend URL. Production replies must reach the deployed backend without ngrok or a developer's Mac.
- [ ] **Verify after switching:** With ngrok stopped, reply `DECLINE` from the phone on a pending test request. Confirm the admin receives the withdrawal notice; cancellation still requires admin review.

### Step 4: Start Backend Server ✅
```bash
npm run dev
```

---

## How It Works

When an admin approves a ride, the customer confirmation lists the ride number, rider, pickup date and time, pickup and drop-off locations, passenger count, and any quoted fare and special requests. This itinerary is not the initial request acknowledgment. Internal booking notes and card details are not included.

To match a confirmation to a booking, look for the same ride number next to the client name in the admin dashboard or under **Ride Number** in the expanded ride details.

Ride requests can include optional flight information (airline, flight number, or terminal). When provided, it appears in the admin ride details and confirmation itinerary. Before deploying this field to an existing database, apply `db/migrations/004_flight_information.sql` without resetting the database.

The day before pickup, expand the approved ride and choose **Day-before confirmation text**. Enter the driver name, phone number, both, or neither, then select **Send confirmation text**. This manual action sends the saved itinerary to the customer's opted-in number; it does not schedule an automatic reminder or change the booking. Submission to Twilio is not proof of delivery.

### New Customer Scenario
```
Customer submits ride request
        ↓
System checks sms_opt_status.first_message_sent
        ↓
NEW CUSTOMER (false or not found)
        ↓
SMS #1: "You've opted in to receive updates... reply OPT OUT to opt out"
SMS #2: "Thank you for requesting your ride..."
        ↓
Database: sms_opt_status.first_message_sent = true
```

### Returning Customer Scenario
```
Customer submits ride request
        ↓
System checks sms_opt_status.first_message_sent
        ↓
RETURNING CUSTOMER (true)
        ↓
SMS #1 ONLY: "Thank you for requesting your ride..."
        ↓
Database: No new sms_opt_status entry
```

### Customer Commands
| Command | What Happens |
|---|---|
| **OPT OUT** | Opted_in = false → Sends "You've opted out..." |
| **OPT IN** | Opted_in = true → Sends "Welcome back! You've opted in..." |
| **DECLINE** | Admin notified with ride IDs → Customer gets confirmation |

---

## Testing Each Scenario

### Test 1: New Customer ✅
1. Use a phone number not in database
2. Submit a ride request
3. **Expect**: 2 SMS received
   - Message 1: Opt-in notification
   - Message 2: Ride confirmation
4. **Verify Database**:
   ```sql
   SELECT * FROM sms_opt_status WHERE phone_number = '+1...';
   -- Should show: opted_in=true, first_message_sent=true
   
   SELECT * FROM sms_messages WHERE phone_number = '+1...' ORDER BY created_at;
   -- Should show: 2 outbound messages (opt_in_notification, ride_confirmation)
   ```

### Test 2: Returning Customer ✅
1. Use same phone number as Test 1
2. Submit another ride request
3. **Expect**: 1 SMS received
   - Message 1: Ride confirmation only (NO opt-in notification)
4. **Verify Database**:
   ```sql
   SELECT * FROM sms_opt_status WHERE phone_number = '+1...';
   -- Should show: same record (no new entry created)
   
   SELECT COUNT(*) FROM sms_messages WHERE phone_number = '+1...' AND message_type='opt_in_notification';
   -- Should show: 1 (not 2)
   ```

### Test 3: Opt Out ✅
1. Customer sends: "OPT OUT"
2. **Expect**: SMS received: "You've opted out..."
3. **Verify Database**:
   ```sql
   SELECT opted_in FROM sms_opt_status WHERE phone_number = '+1...';
   -- Should show: false
   ```

### Test 4: Opt In ✅
1. Customer sends: "OPT IN"
2. **Expect**: SMS received: "Welcome back!..."
3. **Verify Database**:
   ```sql
   SELECT opted_in FROM sms_opt_status WHERE phone_number = '+1...';
   -- Should show: true
   ```

### Test 5: Decline Booking ✅
1. Customer sends: "DECLINE"
2. **Expect 1**: Customer SMS: "Your request has been declined..."
3. **Expect 2**: Admin SMS: "Customer [phone] replied DECLINE. Ride IDs: [list]"
4. **Verify Database**:
   ```sql
   SELECT * FROM sms_messages WHERE phone_number = '+1...' AND body LIKE '%DECLINE%';
   -- Should show inbound message from customer
   ```

---

## Debugging Tips

### Check Webhook Logs
```bash
tail -f webhook-debug.log
```
Shows incoming SMS from Twilio with timestamps

### Query SMS Message History
```sql
SELECT phone_number, direction, message_type, body, created_at 
FROM sms_messages 
WHERE phone_number = '+1234567890'
ORDER BY created_at DESC 
LIMIT 20;
```

### Check Customer Opt Status
```sql
SELECT phone_number, opted_in, first_message_sent, updated_at 
FROM sms_opt_status 
WHERE phone_number = '+1234567890';
```

### View Unconfirmed Rides
```sql
SELECT id, phone_number, first_name, last_name, status, created_at 
FROM rides 
WHERE phone_number = '+1234567890' 
AND status = 'pending'
ORDER BY created_at DESC;
```

---

## Code Files Modified

### New Files Created:
- ✅ `db/migrations/003_add_sms_opt_status.sql` - Database schema
- ✅ `db/queries/smsOptStatus.js` - Database functions
- ✅ `SMS_MESSAGING_FLOW.md` - Complete documentation
- ✅ `SMS_FLOW_DIAGRAMS.md` - Visual diagrams
- ✅ `IMPLEMENTATION_NOTES.md` - Implementation summary

### Files Updated:
- ✅ `utils/sms.js` - Added opt-in/opt-out logic and new SMS functions
- ✅ `api/webhooks.js` - Enhanced webhook to handle OPT OUT, OPT IN, DECLINE commands

---

## API Endpoints (No Changes)

POST `/rides` endpoint behavior remains the same:
- Takes same input (name, phone, email, etc.)
- Now automatically handles opt-in notifications for new customers
- SMS sending happens automatically based on opt status

```javascript
// In POST /rides
const ride = await createRide(userId, { ... });

// This now handles new vs returning customer flow automatically
await sendRideConfirmationToCustomer(phone_number, ride);
```

---

## Important Notes

1. **Phone Number Format**: All numbers auto-converted to E.164 (+1XXXXXXXXXX)
2. **Case Insensitivity**: Commands work regardless of capitalization
3. **Idempotent Operations**: Multiple OPT OUT commands safe (just resend confirmation)
4. **Database Indexes**: Fast lookups on phone_number for performance
5. **Audit Trail**: Every SMS logged for compliance and debugging
6. **Admin Review**: DECLINE commands require manual admin action (safety feature)

---

## Troubleshooting

| Problem | Solution |
|---|---|
| New customer only gets 1 SMS | Check DB migration ran; verify TWILIO credentials |
| OPT OUT command not recognized | Make sure SMS exactly says "OPT OUT" (case-insensitive) |
| Admin not receiving DECLINE notification | Verify ADMIN_PHONE_NUMBER in .env |
| SMS not being logged in database | Check database connection and migration ran |
| Webhook not receiving SMS from Twilio | Verify webhook URL in Twilio console is correct |

---

## Next Steps

1. Apply the SMS migration from Step 1; do not reset an existing database.
2. ✅ Test with each scenario above
3. ✅ Monitor webhook-debug.log for messages
4. ✅ Verify sms_opt_status and sms_messages tables have data
5. ✅ Share credentials securely with team
6. ✅ Set up monitoring for failed SMS

---

## Documentation Reference

For complete details, see:
- [SMS_MESSAGING_FLOW.md](./SMS_MESSAGING_FLOW.md) - Full specification
- [SMS_FLOW_DIAGRAMS.md](./SMS_FLOW_DIAGRAMS.md) - Visual flowcharts
- [IMPLEMENTATION_NOTES.md](./IMPLEMENTATION_NOTES.md) - Technical notes
