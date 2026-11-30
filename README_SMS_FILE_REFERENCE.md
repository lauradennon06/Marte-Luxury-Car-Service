# SMS Implementation - Complete File Reference

## 📚 Documentation Files (Read First!)

### 1. 🚀 [README_SMS_IMPLEMENTATION.md](./README_SMS_IMPLEMENTATION.md)
**Start here!** Complete overview of the entire implementation.
- Summary of features
- Implementation details
- All message flows
- Deployment steps
- Testing checklist
- Troubleshooting guide

**Read time:** 15 minutes
**When to read:** First time setup

---

### 2. ⚡ [SMS_QUICK_START.md](./SMS_QUICK_START.md)
Practical setup and testing guide with step-by-step instructions.
- Setup checklist
- How it works (simplified)
- Testing each scenario
- Debugging tips
- Code files modified
- Troubleshooting table

**Read time:** 10 minutes
**When to read:** During setup and testing

---

### 3. 📖 [SMS_MESSAGING_FLOW.md](./SMS_MESSAGING_FLOW.md)
Complete technical specification document.
- Overview
- Customer journey & SMS flows
- Customer-initiated SMS commands
- Database schema details
- Code implementation
- Integration points
- Testing procedures
- Troubleshooting

**Read time:** 20 minutes
**When to read:** Need technical details

---

### 4. 🎨 [SMS_FLOW_DIAGRAMS.md](./SMS_FLOW_DIAGRAMS.md)
Visual diagrams and flowcharts for all scenarios.
- New customer flow (diagram)
- Returning customer flow (diagram)
- Opt out flow (diagram)
- Opt in flow (diagram)
- Decline booking flow (diagram)
- Database state transitions
- SMS message types reference
- Command recognition matrix

**Read time:** 15 minutes
**When to read:** Need visual understanding

---

### 5. 📝 [IMPLEMENTATION_NOTES.md](./IMPLEMENTATION_NOTES.md)
Technical implementation notes and summary.
- What was implemented
- Database schema changes
- Database query functions
- SMS utility updates
- Webhook handler updates
- Files created/modified
- How to deploy
- Key features
- Testing checklist

**Read time:** 10 minutes
**When to read:** Understanding what changed in code

---

## 💻 Code Files

### Database Files

#### `db/migrations/003_add_sms_opt_status.sql`
Creates the SMS tracking tables in PostgreSQL.

**Tables created:**
1. `sms_opt_status` - Customer opt-in/out preferences
2. `sms_messages` - SMS audit log

**When to use:** Database migration (automatically run)

---

#### `db/queries/smsOptStatus.js` (NEW FILE)
Database query functions for SMS opt status and message logging.

**Functions:**
- `isNewCustomer(phoneNumber)` - Check if customer is new
- `isOptedIn(phoneNumber)` - Check opt-in status
- `markOptInMessageSent(phoneNumber)` - Mark new customer contacted
- `setOptInStatus(phoneNumber, optedIn)` - Update opt status
- `logSMSMessage(...)` - Log SMS to database
- `getSMSMessageHistory(phoneNumber, limit)` - Get message history
- `getLastCustomerMessage(phoneNumber)` - Get latest inbound message

**Imported by:** `utils/sms.js`, `api/webhooks.js`

---

### SMS/Utilities Files

#### `utils/sms.js` (MODIFIED)
Main SMS utility functions for sending messages.

**New imports:**
```javascript
import { 
  isNewCustomer,
  isOptedIn,
  markOptInMessageSent,
  setOptInStatus,
  logSMSMessage,
} from "#db/queries/smsOptStatus";
```

**Modified functions:**
- `sendRideConfirmationToCustomer()` - Now detects new vs returning customers

**New functions:**
- `sendOptOutConfirmationSMS(customerPhone)` - Opt-out confirmation
- `sendOptInConfirmationSMS(customerPhone)` - Opt-in confirmation

**Used by:** `api/rides.js`, `api/webhooks.js`

---

#### `api/webhooks.js` (MODIFIED)
Webhook handler for incoming SMS from Twilio.

**New imports:**
```javascript
import {
  isOptedIn,
  setOptInStatus,
  logSMSMessage,
} from "#db/queries/smsOptStatus";
import {
  sendOptOutConfirmationSMS,
  sendOptInConfirmationSMS,
} from "#utils/sms";
```

**Enhanced endpoint:** `POST /webhooks/twilio/sms`

**Commands handled:**
- `OPT OUT` - Customer opts out
- `OPT IN` - Customer opts in
- `DECLINE` - Customer declines booking
- Other - Generic response

**Uses:** Logs messages, updates database, sends confirmations

---

#### `api/rides.js` (NO CHANGES)
No code changes needed - calls existing `sendRideConfirmationToCustomer()` which now has new logic.

---

## 🔄 Data Flow

### New Customer Submits Ride
```
POST /rides
  ↓
createRide() [api/rides.js]
  ↓
sendRideConfirmationToCustomer() [utils/sms.js]
  ↓
isNewCustomer()? [db/queries/smsOptStatus.js]
  ├─ YES: Send OPT-IN + CONFIRMATION
  │  ├─ logSMSMessage() [db/queries/smsOptStatus.js]
  │  ├─ markOptInMessageSent() [db/queries/smsOptStatus.js]
  │  └─ logSMSMessage() [db/queries/smsOptStatus.js]
  │
  └─ NO: Send CONFIRMATION ONLY
     └─ logSMSMessage() [db/queries/smsOptStatus.js]
```

### Incoming SMS from Twilio
```
POST /webhooks/twilio/sms
  ↓
Webhook receives SMS [api/webhooks.js]
  ↓
logSMSMessage() [db/queries/smsOptStatus.js]
  ↓
Parse command (OPT OUT / OPT IN / DECLINE)
  ├─ OPT OUT:
  │  ├─ setOptInStatus(false) [db/queries/smsOptStatus.js]
  │  └─ sendOptOutConfirmationSMS() [utils/sms.js]
  │
  ├─ OPT IN:
  │  ├─ setOptInStatus(true) [db/queries/smsOptStatus.js]
  │  └─ sendOptInConfirmationSMS() [utils/sms.js]
  │
  └─ DECLINE:
     ├─ getUnconfirmedRideIdsByPhone() [db/queries/rides.js]
     ├─ sendCancellationReviewToAdmin() [utils/sms.js]
     └─ Send TwiML response to customer
```

---

## 🗂️ Directory Structure

```
back-end/backend/
├── 📚 Documentation
│   ├── README_SMS_IMPLEMENTATION.md ← START HERE
│   ├── SMS_QUICK_START.md
│   ├── SMS_MESSAGING_FLOW.md
│   ├── SMS_FLOW_DIAGRAMS.md
│   ├── IMPLEMENTATION_NOTES.md
│   └── README_SMS_FILE_REFERENCE.md ← You are here
│
├── 💾 Database
│   ├── db/
│   │   ├── migrations/
│   │   │   └── 003_add_sms_opt_status.sql ← NEW
│   │   ├── queries/
│   │   │   ├── rides.js
│   │   │   ├── users.js
│   │   │   ├── payments.js
│   │   │   └── smsOptStatus.js ← NEW
│   │   ├── client.js
│   │   └── schema.sql
│   │
│   └── utils/
│       ├── sms.js ← MODIFIED
│       ├── jwt.js
│       ├── cardLink.js
│       └── square.js
│
├── 🌐 API
│   ├── api/
│   │   ├── rides.js
│   │   ├── users.js
│   │   ├── payments.js
│   │   └── webhooks.js ← MODIFIED
│   │
│   ├── middleware/
│   ├── app.js
│   └── server.js
│
└── ⚙️ Configuration
    ├── package.json
    ├── .env
    ├── .gitignore
    └── vitest.config.js
```

---

## 🚀 Setup Order

**Step 1:** Read [README_SMS_IMPLEMENTATION.md](./README_SMS_IMPLEMENTATION.md) (15 min)

**Step 2:** Follow [SMS_QUICK_START.md](./SMS_QUICK_START.md) (10 min)

**Step 3:** Run database migration
```bash
npm run db:reset
```

**Step 4:** Configure Twilio webhook (use [SMS_QUICK_START.md](./SMS_QUICK_START.md) for URL)

**Step 5:** Test scenarios (use [SMS_QUICK_START.md](./SMS_QUICK_START.md))

**Step 6:** Reference [SMS_MESSAGING_FLOW.md](./SMS_MESSAGING_FLOW.md) for detailed specs

**Step 7:** Refer to [SMS_FLOW_DIAGRAMS.md](./SMS_FLOW_DIAGRAMS.md) for visual understanding

---

## 📊 Database Schema Summary

### `sms_opt_status` Table
```sql
id                  SERIAL PRIMARY KEY
phone_number        TEXT UNIQUE NOT NULL
opted_in            BOOLEAN DEFAULT true
first_message_sent  BOOLEAN DEFAULT false
created_at          TIMESTAMP DEFAULT NOW()
updated_at          TIMESTAMP DEFAULT NOW()
```

### `sms_messages` Table
```sql
id                  SERIAL PRIMARY KEY
phone_number        TEXT NOT NULL
ride_id             INTEGER FK (rides.id)
direction           TEXT NOT NULL ('inbound' or 'outbound')
message_type        TEXT
body                TEXT NOT NULL
status              TEXT DEFAULT 'sent'
twilio_sid          TEXT
created_at          TIMESTAMP DEFAULT NOW()
```

---

## 🔑 Key Concepts

### New vs Returning Customer
- **New:** `first_message_sent = false` → Gets 2 SMS
- **Returning:** `first_message_sent = true` → Gets 1 SMS

### Opt Status
- **Opted In:** `opted_in = true` → Receives messages
- **Opted Out:** `opted_in = false` → No messages sent

### SMS Types
- `opt_in_notification` - Initial message to new customers
- `ride_confirmation` - Ride request confirmation
- `opt_out_confirmation` - Opt-out confirmation
- `opt_in_confirmation` - Opt-in confirmation
- `customer_reply` - Inbound from customer
- `decline_confirmation` - Decline confirmation

---

## ✅ Implementation Checklist

- [x] Database schema created (003_add_sms_opt_status.sql)
- [x] Database queries implemented (smsOptStatus.js)
- [x] SMS utilities updated (sms.js)
- [x] Webhook handler enhanced (webhooks.js)
- [x] Documentation written (all .md files)
- [x] Code syntax verified (node -c)
- [x] Ready for deployment

---

## ❓ Common Questions

**Q: Where do I start?**
A: Read [README_SMS_IMPLEMENTATION.md](./README_SMS_IMPLEMENTATION.md) first

**Q: How do I set up the database?**
A: Follow [SMS_QUICK_START.md](./SMS_QUICK_START.md) Step 1

**Q: How do I test it?**
A: Follow [SMS_QUICK_START.md](./SMS_QUICK_START.md) Step 2 (5 test cases)

**Q: What if something breaks?**
A: See troubleshooting section in [SMS_QUICK_START.md](./SMS_QUICK_START.md)

**Q: I need technical details**
A: See [SMS_MESSAGING_FLOW.md](./SMS_MESSAGING_FLOW.md)

**Q: I need to understand the flow visually**
A: See [SMS_FLOW_DIAGRAMS.md](./SMS_FLOW_DIAGRAMS.md)

---

## 📞 Support

For issues or questions, refer to:
1. [SMS_QUICK_START.md](./SMS_QUICK_START.md) - Quick answers
2. [SMS_MESSAGING_FLOW.md](./SMS_MESSAGING_FLOW.md) - Technical details
3. [SMS_FLOW_DIAGRAMS.md](./SMS_FLOW_DIAGRAMS.md) - Visual guides
4. Webhook debug log: `webhook-debug.log`
5. Database queries: See examples in SMS_QUICK_START.md

---

## 📋 Version Info

**Implementation Date:** November 21, 2024
**Status:** ✅ Complete and Ready for Deployment
**Database:** PostgreSQL (all migrations included)
**Twilio:** Fully integrated
**Testing:** 5 test scenarios documented

---

**Next: Start with [README_SMS_IMPLEMENTATION.md](./README_SMS_IMPLEMENTATION.md)**
