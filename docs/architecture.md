# SurgeTix architecture

## Components

```mermaid
flowchart LR
  user([User / k6]) -->|sign-in| cognito[Cognito User Pool]
  user -->|"POST /events/{id}/bookings<br/>Idempotency-Key"| apigw[API Gateway REST<br/>Cognito authorizer + throttling]
  user -->|"GET /bookings/{id}"| apigw
  apigw --> submit[submitBooking λ]
  apigw --> reads[getBooking / listMyBookings /<br/>getEvent / createEvent λ]
  submit -->|"PutItem PENDING<br/>(attribute_not_exists)"| bookings[(Bookings)]
  submit -->|GetItem, cached 5 s| events[(Events<br/>capacity · sold · held · available)]
  submit -->|SendMessage| sqs[[SQS booking-requests<br/>+ DLQ]]
  sqs --> pipe{{EventBridge Pipe<br/>batch 1 · FIRE_AND_FORGET}}
  pipe --> saga[[Step Functions<br/>BookingSaga]]
  saga <-->|direct SDK: TransactWriteItems / UpdateItem| events
  saga <--> bookings
  saga -->|Put tickets in confirm txn| tickets[(Tickets)]
  saga --> pay[fakePayment λ] --> payments[(Payments)]
  saga --> inspector[reserveFailureInspector λ]
  saga -->|ConfirmFailed / CompensationFailed| sagadlq[[saga-failures queue]]
  saga -->|PutEvents| bus{{EventBridge bus surgetix-dev}}
  bus -->|BookingConfirmed| tg[ticketGenerator λ] -->|JSON + QR PNG| s3[(S3 tickets<br/>private, 30-day expiry)]
  tg -->|TicketsIssued| bus
  bus -->|TicketsIssued / BookingFailed| notifier[notifier λ] -->|presigned links| ses[SES]
  scheduler([EventBridge Scheduler<br/>every 5 min]) --> sweeper[holdSweeper λ]
  sweeper -->|release expired holds| events
  sweeper --> bookings
```

**Why each service** (the README has the longer version):

- **API Gateway (REST).** Managed HTTPS, a Cognito authorizer per route, stage throttling
  (1,000 rps / 2,000 burst) as the first line of defence, and request body validation.
- **submitBooking only records intent.** It never touches inventory. That keeps the API
  fast and moves all contention behind the queue.
- **SQS** is the waiting line. It absorbs a burst far larger than the saga or DynamoDB
  could take directly. Its DLQ catches anything the Pipe cannot hand over after 3 tries.
- **EventBridge Pipes** moves messages to Step Functions without glue code. Failed
  StartExecution calls (e.g. throttling) leave the message in SQS to retry.
- **Step Functions (Standard)** runs the saga: retries, timeouts and compensation are
  declared, not hand-coded, and each booking's path is visible in the console.
- **DynamoDB transactions** enforce correctness: no oversell, ticket rows only together with
  confirmation, and conditional status transitions.
- **EventBridge bus** decouples side effects (ticket files, e-mails) from the critical path.
- **Scheduler + holdSweeper** is the safety net that guarantees no stuck inventory.

## Booking states

```mermaid
stateDiagram-v2
  [*] --> PENDING: submitBooking (conditional put)
  PENDING --> HELD: ReserveTickets (txn: available >= q)
  PENDING --> REJECTED_SOLD_OUT: inspector, available < q
  PENDING --> REJECTED_INVALID: inspector, bad event/quantity
  PENDING --> EXPIRED: sweeper (never processed) / reserve contention
  HELD --> PAID: MarkPaid (#s = HELD)
  HELD --> FAILED_PAYMENT: VoidPayment + ReleaseTickets
  HELD --> EXPIRED: sweeper releases expired hold
  EXPIRED --> FAILED_PAYMENT: paid after expiry, refunded (HOLD_EXPIRED_REFUNDED)
  PAID --> CONFIRMED: ConfirmBooking (txn: counters + booking + tickets)
  CONFIRMED --> [*]
  FAILED_PAYMENT --> [*]
  REJECTED_SOLD_OUT --> [*]
  REJECTED_INVALID --> [*]
  EXPIRED --> [*]
```

Every arrow is a **conditional** write on the expected previous status. When two actors race
(saga vs sweeper, or a duplicate execution), exactly one wins and the other sees a condition
failure and stands down.

## The saga

### Happy path

```mermaid
sequenceDiagram
  autonumber
  participant P as Pipe
  participant S as BookingSaga
  participant D as DynamoDB
  participant F as fakePayment
  participant B as EventBridge
  P->>S: StartExecution {bookingId, eventId, userId, quantity}
  S->>D: ReserveTickets: TransactWrite(Event held+=q, available-=q IF available>=q,<br/>Booking PENDING→HELD, holdExpiresAt=now+10m)
  S->>F: ProcessPayment {amount = q × 2500}
  F-->>S: {paymentId}  (idempotent per booking)
  S->>D: MarkPaid: Booking HELD→PAID
  S->>D: ConfirmBooking: TransactWrite(Event held-=q, sold+=q,<br/>Booking PAID→CONFIRMED, Put q tickets)
  S->>B: PublishConfirmed (BookingConfirmed)
  B-->>B: ticketGenerator → S3 → TicketsIssued → notifier → SES
```

### Failure paths

```mermaid
flowchart TD
  R[ReserveTickets] -->|TransactionCanceled| I[InspectReserveFailure]
  I -->|RETRY: conflict| W[Backoff 1..2^n s] --> R
  I -->|NOOP: duplicate| N([AlreadyHandled])
  I -->|SOLD_OUT / INVALID / GAVE_UP| PF[PublishFailed]
  R --> P[ProcessPayment]
  P -->|PaymentProviderTimeout| P
  P -->|"PaymentDeclined (never retried)<br/>or retries exhausted"| V[VoidPayment<br/>refund-if-charged]
  V --> RT[ReleaseTickets<br/>held-=q, available+=q, soldOut=false]
  RT -->|condition failed: sweeper got it| PF
  RT --> PF
  P --> M[MarkPaid]
  M -->|"condition failed:<br/>hold already EXPIRED"| RX[RefundExpiredHold] --> MR[MarkRefunded<br/>FAILED_PAYMENT] --> PF
  M --> C[ConfirmBooking<br/>10 retries, full jitter]
  C -->|still failing| Q[RecordConfirmFailure<br/>saga-failures queue] --> X([ConfirmFailedNeedsManualFix])
  PF --> OK([BookingFailedHandled])
```

A rejection or a compensated failure ends in a **Succeed** state: it is a valid business
outcome. Only states that need a human (`ConfirmFailedNeedsManualFix`,
`CompensationFailedNeedsManualFix`, `ReserveInspectionFailed`) fail the execution. Each of
them trips the "saga failed" alarm, and the first two also leave a message in the alarmed
`saga-failures` queue.

## Monitoring (deliberately minimal)

One CloudWatch dashboard (API 4xx/5xx, queue depth, saga started/succeeded/failed, Lambda
errors, DynamoDB throttles, DLQ sizes) and two alarms (any DLQ message; any failed saga
execution), both e-mailing the alert address through SNS. Lambda logs are structured JSON
(Powertools) with `bookingId` on every line, kept for 3 days.
