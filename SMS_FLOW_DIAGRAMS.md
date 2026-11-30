# SMS Messaging Flow - Visual Diagrams

## 1. New Customer Flow

```
┌─────────────────────────────────────────────────────────────┐
│          New Phone Number Submits Ride Request              │
└──────────────────────┬──────────────────────────────────────┘
                       │
                       ▼
        ┌──────────────────────────────┐
        │  Is phone number new?        │
        │ (first_message_sent = false) │
        └──────────────┬───────────────┘
                       │ YES
                       ▼
        ┌──────────────────────────────────────────┐
        │ SEND OPT-IN NOTIFICATION (Message 1)     │
        │ "You've opted in to receive updates...   │
        │  To opt out, reply OPT OUT"              │
        └──────────────┬───────────────────────────┘
                       │
                       ▼
        ┌──────────────────────────────────────────┐
        │ SEND RIDE CONFIRMATION (Message 2)       │
        │ "Thank you for requesting your ride...   │
        │  To cancel, reply DECLINE"               │
        └──────────────┬───────────────────────────┘
                       │
                       ▼
        ┌──────────────────────────────────────────┐
        │ UPDATE DATABASE:                         │
        │ sms_opt_status.first_message_sent=true   │
        │ sms_opt_status.opted_in=true             │
        │ Log 2 messages in sms_messages table      │
        └──────────────┬───────────────────────────┘
                       │
                       ▼
        ┌──────────────────────────────────────────┐
        │ NOTIFY ADMIN:                            │
        │ "New ride request from [phone]"          │
        └──────────────────────────────────────────┘
```

---

## 2. Returning Customer Flow

```
┌─────────────────────────────────────────────────────────────┐
│       Existing Phone Number Submits Ride Request            │
└──────────────────────┬──────────────────────────────────────┘
                       │
                       ▼
        ┌──────────────────────────────┐
        │  Is phone number new?        │
        │ (first_message_sent = false) │
        └──────────────┬───────────────┘
                       │ NO (Returning Customer)
                       ▼
        ┌──────────────────────────────────────────┐
        │ SEND RIDE CONFIRMATION ONLY (Message 1)  │
        │ "Thank you for requesting your ride...   │
        │  To cancel, reply DECLINE"               │
        └──────────────┬───────────────────────────┘
                       │
                       ▼
        ┌──────────────────────────────────────────┐
        │ UPDATE DATABASE:                         │
        │ Log 1 message in sms_messages table       │
        │ (DO NOT create new sms_opt_status entry) │
        └──────────────┬───────────────────────────┘
                       │
                       ▼
        ┌──────────────────────────────────────────┐
        │ NOTIFY ADMIN:                            │
        │ "New ride request from [phone]"          │
        └──────────────────────────────────────────┘
```

---

## 3. Customer Opts Out Flow

```
┌─────────────────────────────────────────────────────────────┐
│          Customer Sends: "OPT OUT"                          │
└──────────────────────┬──────────────────────────────────────┘
                       │
                       ▼
        ┌──────────────────────────────┐
        │ Webhook receives SMS         │
        │ Logs to sms_messages table   │
        │ (direction='inbound')        │
        └──────────────┬───────────────┘
                       │
                       ▼
        ┌──────────────────────────────────────┐
        │ UPDATE DATABASE:                     │
        │ sms_opt_status.opted_in = false      │
        │ sms_opt_status.updated_at = now()    │
        └──────────────┬────────────────────────┘
                       │
                       ▼
        ┌──────────────────────────────────────────────┐
        │ SEND OPT-OUT CONFIRMATION:                   │
        │ "You've opted out of Marte messages.         │
        │  You will no longer receive updates about    │
        │  rides. To opt back in, reply OPT IN"        │
        └──────────────┬────────────────────────────────┘
                       │
                       ▼
        ┌──────────────────────────────────────┐
        │ LOG in sms_messages:                 │
        │ (direction='outbound',               │
        │  message_type='opt_out_confirmation')│
        └──────────────────────────────────────┘
```

---

## 4. Customer Opts In Flow

```
┌─────────────────────────────────────────────────────────────┐
│          Customer Sends: "OPT IN"                           │
└──────────────────────┬──────────────────────────────────────┘
                       │
                       ▼
        ┌──────────────────────────────┐
        │ Webhook receives SMS         │
        │ Logs to sms_messages table   │
        │ (direction='inbound')        │
        └──────────────┬───────────────┘
                       │
                       ▼
        ┌──────────────────────────────────────┐
        │ UPDATE DATABASE:                     │
        │ sms_opt_status.opted_in = true       │
        │ sms_opt_status.updated_at = now()    │
        └──────────────┬────────────────────────┘
                       │
                       ▼
        ┌──────────────────────────────────────────────┐
        │ SEND OPT-IN CONFIRMATION:                    │
        │ "Welcome back! You've opted in to receive    │
        │  Marte messages. You'll now receive updates  │
        │  about your rides. To opt out, reply OPT OUT"│
        └──────────────┬────────────────────────────────┘
                       │
                       ▼
        ┌──────────────────────────────────────┐
        │ LOG in sms_messages:                 │
        │ (direction='outbound',               │
        │  message_type='opt_in_confirmation') │
        └──────────────────────────────────────┘
```

---

## 5. Customer Declines Booking Flow

```
┌─────────────────────────────────────────────────────────────┐
│        Customer Sends: "DECLINE"                            │
└──────────────────────┬──────────────────────────────────────┘
                       │
                       ▼
        ┌──────────────────────────────┐
        │ Webhook receives SMS         │
        │ Logs to sms_messages table   │
        │ (direction='inbound')        │
        └──────────────┬───────────────┘
                       │
                       ▼
        ┌──────────────────────────────────────────────┐
        │ QUERY DATABASE:                              │
        │ Find unconfirmed rides for this phone number │
        │ Return list of ride IDs                      │
        └──────────────┬────────────────────────────────┘
                       │
                       ├─────────────────┬──────────────────┐
                       │                 │                  │
                       ▼                 ▼                  ▼
        ┌──────────────────┐  ┌──────────────────┐  ┌───────────────┐
        │ SEND TO CUSTOMER:│  │  SEND TO ADMIN:  │  │  LOG MESSAGE: │
        │ "Your request    │  │ "Customer        │  │  direction=   │
        │  has been        │  │  [phone] replied │  │  'outbound'   │
        │  declined. For   │  │  DECLINE. Rides: │  │  message_type=│
        │  assistance,     │  │  [id_list]. Rev. │  │  'decline_    │
        │  call 914-...    │  │  in dashboard."  │  │  confirmation'│
        │  or email info@..│  │                  │  └───────────────┘
        └──────────────────┘  └──────────────────┘
                       │                 │
                       ▼                 ▼
        ┌──────────────────────────────────────────┐
        │ ADMIN MUST MANUALLY:                     │
        │ 1. Review the ride IDs in the message    │
        │ 2. Log into admin dashboard              │
        │ 3. Confirm which ride(s) to cancel       │
        │ 4. Update status to 'cancelled'          │
        │ 5. Send confirmation to customer         │
        └──────────────────────────────────────────┘
```

---

## 6. Database State Transitions

### For New Customer's First Ride:
```
┌─────────────────────────────────────────────┐
│ sms_opt_status entry created:               │
│ ┌───────────────────────────────────────┐  │
│ │ phone_number: +19876543210            │  │
│ │ opted_in: true                        │  │
│ │ first_message_sent: true  ← CHANGED   │  │
│ │ created_at: 2024-11-21 13:45:00       │  │
│ │ updated_at: 2024-11-21 13:45:00       │  │
│ └───────────────────────────────────────┘  │
└─────────────────────────────────────────────┘
```

### After Customer Opts Out:
```
┌─────────────────────────────────────────────┐
│ sms_opt_status entry updated:               │
│ ┌───────────────────────────────────────┐  │
│ │ phone_number: +19876543210            │  │
│ │ opted_in: false  ← CHANGED             │  │
│ │ first_message_sent: true               │  │
│ │ created_at: 2024-11-21 13:45:00        │  │
│ │ updated_at: 2024-11-21 13:50:00 ← UPD │  │
│ └───────────────────────────────────────┘  │
└─────────────────────────────────────────────┘
```

### After Customer Opts In:
```
┌─────────────────────────────────────────────┐
│ sms_opt_status entry updated:               │
│ ┌───────────────────────────────────────┐  │
│ │ phone_number: +19876543210            │  │
│ │ opted_in: true  ← CHANGED              │  │
│ │ first_message_sent: true               │  │
│ │ created_at: 2024-11-21 13:45:00        │  │
│ │ updated_at: 2024-11-21 13:55:00 ← UPD │  │
│ └───────────────────────────────────────┘  │
└─────────────────────────────────────────────┘
```

---

## 7. SMS Message Types Reference

| Message Type | Direction | Auto-Sent | Use Case |
|---|---|---|---|
| `opt_in_notification` | outbound | Yes | First SMS to new customers |
| `ride_confirmation` | outbound | Yes | Sent to all customers on ride request |
| `opt_out_confirmation` | outbound | Yes | Sent when customer replies OPT OUT |
| `opt_in_confirmation` | outbound | Yes | Sent when customer replies OPT IN |
| `decline_confirmation` | outbound | Yes | Sent when customer replies DECLINE |
| `customer_reply` | inbound | No | Logged when customer sends SMS |
| `price_quote` | outbound | Yes | Sent with payment link |
| `ride_approved` | outbound | Yes | Sent when admin approves ride |
| `ride_completion` | outbound | Yes | Sent when ride is complete |

---

## 8. Command Recognition Matrix

| Command | Case Sensitivity | Triggers | Action |
|---|---|---|---|
| OPT OUT | Insensitive (→ uppercase) | opt_out_confirmation SMS | Update opted_in=false |
| OPT IN | Insensitive (→ uppercase) | opt_in_confirmation SMS | Update opted_in=true |
| DECLINE | Insensitive (→ uppercase) | decline_confirmation SMS + admin notification | Log decline, alert admin |
| CONFIRM | Insensitive | Generic response | Direct to card link |
| STOP | Insensitive | Twilio handles auto-reply | Acknowledged |
| Other | N/A | Generic response | "Our team will respond shortly" |
