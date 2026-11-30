# SMS Opt-Out/Opt-In Implementation Summary

## What Was Implemented

### 1. Database Schema Changes
**File:** `db/migrations/003_add_sms_opt_status.sql`

New tables:
- **`sms_opt_status`**: Tracks opt-in/opt-out preferences and whether customer has seen initial opt-in message
  - `phone_number` (unique): Customer phone number
  - `opted_in` (boolean): Current opt status
  - `first_message_sent` (boolean): Whether initial opt-in notification was sent
  - Includes indexes for fast lookups

- **`sms_messages`**: Audit log of all SMS sent and received
  - Tracks direction (inbound/outbound)
  - Records message type and content
  - Links to rides for context
  - Stores Twilio message SID for tracking

---

### 2. Database Query Functions
**File:** `db/queries/smsOptStatus.js`

Functions created:
- **`isNewCustomer(phoneNumber)`**: Check if customer needs opt-in message
- **`isOptedIn(phoneNumber)`**: Check if customer has opted in
- **`markOptInMessageSent(phoneNumber)`**: Mark that opt-in message was sent
- **`setOptInStatus(phoneNumber, optedIn)`**: Update opt-in/opt-out status
- **`logSMSMessage(...)`**: Log all SMS for audit trail
- **`getSMSMessageHistory(phoneNumber, limit)`**: Retrieve message history
- **`getLastCustomerMessage(phoneNumber)`**: Get most recent customer message

---

### 3. SMS Utility Updates
**File:** `utils/sms.js`

**Modified Function:**
- **`sendRideConfirmationToCustomer()`**: Now handles new vs returning customer flow
  - New customers: Sends opt-in notification + ride confirmation
  - Returning customers: Sends only ride confirmation
  - Logs all messages to database

**New Functions:**
- **`sendOptOutConfirmationSMS()`**: Confirmation when customer opts out
- **`sendOptInConfirmationSMS()`**: Confirmation when customer opts in

---

### 4. Webhook Handler Updates
**File:** `api/webhooks.js`

**Enhanced Functionality:**
- Logs all inbound SMS to database
- Handles **OPT OUT** command
  - Updates customer status to opted out
  - Sends confirmation message
- Handles **OPT IN** command
  - Updates customer status to opted in
  - Sends confirmation message
- Handles **DECLINE** command
  - Sends confirmation to customer
  - Notifies admin with ride IDs for manual cancellation
- Case-insensitive command parsing
- Proper TwiML response formatting

---

## Messaging Flow Summary

### New Customer (First Ride Request)
```
1. Customer submits ride with new phone number
   ↓
2. System checks sms_opt_status table
   ↓
3. NEW CUSTOMER detected (first_message_sent = false)
   ↓
4. Send: "You've opted in to receive ride updates..."
   ↓
5. Send: "Thank you for requesting your ride..."
   ↓
6. Update: Mark customer as opt-in message sent
```

### Returning Customer (Subsequent Ride Request)
```
1. Customer submits ride with existing phone number
   ↓
2. System checks sms_opt_status table
   ↓
3. RETURNING CUSTOMER detected (first_message_sent = true)
   ↓
4. Send: "Thank you for requesting your ride..." ONLY
```

### Customer Sends "OPT OUT"
```
1. SMS received: "OPT OUT"
   ↓
2. Update sms_opt_status.opted_in = false
   ↓
3. Send: "You've opted out... To opt back in, reply OPT IN"
```

### Customer Sends "OPT IN"
```
1. SMS received: "OPT IN"
   ↓
2. Update sms_opt_status.opted_in = true
   ↓
3. Send: "Welcome back! You've opted in..."
```

### Customer Sends "DECLINE"
```
1. SMS received: "DECLINE"
   ↓
2. Query unconfirmed rides for this phone number
   ↓
3. Send to customer: "Your request has been declined..."
   ↓
4. Send to admin: "Customer declined. Ride IDs: [list]"
```

---

## Files Created/Modified

### Created:
✅ `db/migrations/003_add_sms_opt_status.sql` - Database schema
✅ `db/queries/smsOptStatus.js` - Database functions
✅ `SMS_MESSAGING_FLOW.md` - Complete documentation

### Modified:
✅ `utils/sms.js` - Added import for opt status functions, updated `sendRideConfirmationToCustomer()`, added confirmation functions
✅ `api/webhooks.js` - Enhanced command handling for OPT OUT, OPT IN, DECLINE

---

## How to Deploy

### 1. Run Database Migration
```bash
npm run db:schema  # This runs all migrations including the new one
# OR if schema.sql includes the migration reference
npm run db:reset   # Reset and seed the database
```

### 2. Install Dependencies (if needed)
All required dependencies (pg, twilio) are already in package.json

### 3. Test the Implementation
See SMS_MESSAGING_FLOW.md for detailed test cases

### 4. Verify Twilio Webhook Configuration
Ensure Twilio SMS is configured to POST to:
```
https://your-domain.com/webhooks/twilio/sms
```

---

## Key Features

✅ **New vs Returning Customer Detection**: Automatic differentiation based on `first_message_sent` flag
✅ **Opt-In/Opt-Out Management**: Persistent status tracking in database
✅ **Decline During Booking**: Customers can reply DECLINE to cancel requests
✅ **Admin Notifications**: Auto-notification when customer declines (requires manual review)
✅ **Audit Trail**: All SMS logged with timestamps, message SIDs, and types
✅ **Case Insensitive Commands**: "opt out", "OPT OUT", "Opt Out" all work
✅ **Phone Number Normalization**: Automatic E.164 format conversion
✅ **Idempotent Operations**: Multiple OPT OUT/IN safe; just resend confirmations

---

## Important Notes

1. **Migration Required**: The new tables won't exist until you run the database schema/migration
2. **Twilio Configuration**: Make sure all env vars are set (TWILIO_ACCOUNT_SID, TWILIO_API_KEY_SID, TWILIO_API_KEY_SECRET, TWILIO_PHONE_NUMBER)
3. **Admin Phone Number**: ADMIN_PHONE_NUMBER must be set for DECLINE notifications
4. **Message Logging**: All SMS are logged for compliance and debugging purposes
5. **Commands**: OPT OUT, OPT IN, and DECLINE are case-insensitive but case-insensitive parsing converts to uppercase

---

## Testing Checklist

- [ ] Run database migration
- [ ] New customer gets 2 SMS (opt-in + confirmation)
- [ ] Returning customer gets 1 SMS (confirmation only)
- [ ] Customer can reply "OPT OUT" and receives confirmation
- [ ] Customer can reply "OPT IN" and receives confirmation
- [ ] Customer can reply "DECLINE" and admin is notified
- [ ] Check sms_messages table has all messages logged
- [ ] Check sms_opt_status has correct opt_in and first_message_sent values
- [ ] Webhook logs show in webhook-debug.log
