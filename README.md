# SurgeTix

**A serverless flash-sale ticketing backend on AWS that never oversells, never loses a payment,
and never strands inventory, even when thousands of people hit "buy" at the same second.**

> **Status (2026-12-21):** deployed to a dev stage in ap-south-1. 119 unit tests (incl. a
> simulation of every saga path) and 11 integration tests against the real stage pass; a real
> confirmation e-mail was sent; the 500-request load test passed every invariant but hit Lambda
> throttling (account concurrency 10, see section 5). CI/CD works: a push to `main` runs the
> checks, deploys through GitHub OIDC (no stored AWS keys) and runs the integration tests.
> The 10,000-request run has not been done.

---

## 1. The problem

A flash sale is a concurrency problem with money attached: 10,000 people try to buy 500 tickets
in the same moment. A naive "read stock, then write stock" backend oversells. A naive "charge,
then reserve" backend takes money for tickets that don't exist. A crash halfway through leaves
tickets held forever. SurgeTix is built to make those three failures impossible:

1. **No overselling.** It never sells more tickets than exist.
2. **No lost money.** Nobody is charged without getting a ticket.
3. **No stuck inventory.** If a booking fails halfway, its tickets go back on sale.

The system also has to stay up during the rush (no 5xx errors), and an automated checker has to
**prove** the guarantees after every load test.

## 2. Architecture

```mermaid
flowchart LR
  user([User / k6]) -->|sign-in| cognito[Cognito]
  user -->|POST booking + Idempotency-Key| apigw[API Gateway<br/>authorizer + throttling]
  apigw --> submit[submitBooking λ<br/>records intent only]
  submit --> bookings[(Bookings)]
  submit --> sqs[[SQS + DLQ<br/>the waiting line]]
  sqs --> pipe{{EventBridge Pipe}}
  pipe --> saga[[Step Functions<br/>BookingSaga]]
  saga <-->|DynamoDB transactions| events[(Events<br/>inventory counters)]
  saga --> pay[fakePayment λ]
  saga -->|PutEvents| bus{{EventBridge}}
  bus --> tg[ticketGenerator λ] --> s3[(S3 tickets<br/>JSON + QR)]
  bus --> notifier[notifier λ] --> ses[SES e-mail]
  sched([Scheduler 5 min]) --> sweeper[holdSweeper λ] --> events
```

Detailed diagrams (components, booking state machine, saga happy and failure paths):
[docs/architecture.md](docs/architecture.md).

| Service                        | Why it is here                                                                                                                                                                                                                        |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Cognito**                    | Sign-up/sign-in; issues the JWT that API Gateway verifies, so Lambdas get a trusted `userId` for free.                                                                                                                                |
| **API Gateway (REST)**         | Public HTTPS with a Cognito authorizer on every route but `GET /events/{id}`, body validation, and stage throttling (1,000 rps / 2,000 burst) as the first line of defence.                                                           |
| **Lambda** (Node.js 22, arm64) | Small single-purpose functions with one IAM role each. `submitBooking` only records intent and enqueues, never touching inventory, so the API stays fast under any load.                                                              |
| **SQS + DLQ**                  | The waiting line. It absorbs a burst far larger than the backend could take and hands it over at a controlled pace. Nothing is dropped: failures retry, then land in a DLQ.                                                           |
| **EventBridge Pipes**          | Moves queue messages into Step Functions without glue code. When `StartExecution` is throttled, the message simply waits in SQS.                                                                                                      |
| **Step Functions (Standard)**  | Runs the booking **saga** (reserve → pay → confirm, with compensation). Retries and error handling are declared, not hand-coded, and every booking's path is inspectable. DynamoDB steps are **direct SDK integrations** (no Lambda). |
| **DynamoDB (on-demand)**       | Conditional writes and multi-item transactions are what make the guarantees hold, not application locks.                                                                                                                              |
| **EventBridge bus**            | Decouples side effects (ticket files, e-mails) from the critical booking path.                                                                                                                                                        |
| **EventBridge Scheduler**      | Runs the hold sweeper every 5 minutes, the safety net for "no stuck inventory".                                                                                                                                                       |
| **S3**                         | Private ticket storage (JSON + QR PNG), accessed only through short-lived presigned URLs; objects expire after 30 days.                                                                                                               |
| **SES**                        | Booking-confirmed / booking-failed e-mails (sandbox: verified recipients only).                                                                                                                                                       |
| **IAM + GitHub OIDC**          | Least privilege per function; CI/CD deploys with short-lived OIDC credentials and no stored keys.                                                                                                                                     |
| **Budgets, CloudWatch**        | A $10/month budget alert; one dashboard and two alarms (deliberately minimal).                                                                                                                                                        |

## 3. How each guarantee is enforced

| #      | Invariant                                                           | Enforced by                                                                                                                                                                                                                                                                                                               | Where                                                                                                                                                           |
| ------ | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **I1** | No oversell: `sold + held <= capacity`                              | `ReserveTickets` is one DynamoDB transaction whose event update carries `ConditionExpression: available >= :q`. DynamoDB conditions can't do arithmetic, so `available` is its own counter, kept in step by every transition ([ADR-002](docs/decisions.md#adr-002-an-explicit-available-counter-deviation-from-spec-83)). | [booking-saga.ts](infra/lib/saga/booking-saga.ts) `ReserveTickets`                                                                                              |
| **I2** | `CONFIRMED` ⇔ payment succeeded, with exactly `quantity` tickets    | `ConfirmBooking` moves the counters, flips the booking `PAID → CONFIRMED` and **puts the ticket rows in the same transaction**: all or nothing. Every failure path first calls an idempotent _void/refund_, then releases. A payment that lands after the hold expired is refunded.                                       | `ConfirmBooking`, `VoidPayment`, `RefundExpiredHold` in [booking-saga.ts](infra/lib/saga/booking-saga.ts); [fake-payment](services/fake-payment/src/handler.ts) |
| **I3** | Every booking final within 15 min, no stuck holds                   | 10-minute holds + the **hold sweeper** every 5 minutes, which releases expired holds atomically and also expires bookings that never reached the saga. Both are conditional, so a race with the saga is safe.                                                                                                             | [hold-sweeper](services/hold-sweeper/src/handler.ts)                                                                                                            |
| **I4** | Idempotency                                                         | `bookingId = sha256(userId:Idempotency-Key)[:26]` + `PutItem ... attribute_not_exists`: a retry maps to the same booking. The saga's first write is conditional on `PENDING`, so duplicate executions are no-ops. The payment provider is idempotent per booking.                                                         | [booking-id.ts](services/shared/src/booking-id.ts), [submit-booking](services/submit-booking/src/handler.ts)                                                    |
| **I5** | Conservation: `Σ confirmed quantity == soldCount`, `heldCount == 0` | Follows from I1–I3 and is checked independently.                                                                                                                                                                                                                                                                          | [invariants.ts](scripts/lib/invariants.ts)                                                                                                                      |

Every status change is a conditional update on the expected previous status, so two actors (saga
vs sweeper, or two executions) can never both move the same booking.

The **invariant checker** (`npm run check -- --event <id>`) scans Bookings, Tickets, Payments and
Events after a run and prints PASS/FAIL for I1–I5 plus "all DLQs empty". It exits 1 on any
failure and writes `reports/<timestamp>-<eventId>.{json,md}`. Its logic is unit-tested against
deliberately broken data (oversell, a charge without a ticket, stuck holds, duplicates).

## 4. The saga

Happy path: **Reserve** (hold tickets, `PENDING → HELD`) → **Pay** (fake provider) →
**MarkPaid** (`HELD → PAID`) → **Confirm** (one transaction: counters + booking + tickets) →
**Publish** `BookingConfirmed`.

Failure handling:

- **Reserve cancelled.** An inspector checks the current state: sold out → `REJECTED_SOLD_OUT`;
  duplicate run → no-op; otherwise it was a **transaction conflict** on the hot event item, so
  back off with jitter and retry ([ADR-007](docs/decisions.md#adr-007-a-reserve-failure-is-not-always-sold-out)).
- **Payment declined** (never retried) or **timed out** (retried twice) → **void payment →
  release tickets** → `FAILED_PAYMENT`.
- **Paid, but the sweeper already expired the hold** → refund → `FAILED_PAYMENT /
HOLD_EXPIRED_REFUNDED`.
- **Confirm keeps failing** (10 jittered retries) → parked in the `saga-failures` queue →
  `ConfirmFailedNeedsManualFix` (alarmed). A paid booking is never silently dropped.

Diagrams: [docs/architecture.md#the-saga](docs/architecture.md#the-saga). Every path above is
covered by [tests/unit/saga.test.ts](tests/unit/saga.test.ts). Those tests execute the
**synthesized** state machine definition in a small ASL interpreter, with real JSONata evaluation.

## 5. Load test results

> Every number below comes from a `reports/` file produced by a real run on the deployed dev
> stage in ap-south-1. Empty cells have not been run yet. Cost is filled only from Cost Explorer
> 24 h after the run.

| Metric                                      | 500-request smoke run                  | 10,000-request run |
| ------------------------------------------- | -------------------------------------- | ------------------ |
| Total requests                              | 500                                    | _pending_          |
| Duration                                    | 30 s (+31 s to settle)                 | _pending_          |
| Peak (target) / average rps                 | 21 / 16.7                              | _pending_          |
| Accepted (202)                              | 267                                    | _pending_          |
| Tickets sold / capacity                     | 500 / 500                              | _pending_          |
| Rejected sold out (409 + REJECTED_SOLD_OUT) | 96 + 38                                | _pending_          |
| Failed payments (compensated)               | 17                                     | _pending_          |
| Duplicates sent / caught                    | 35 / 28 (0 mismatches)                 | _pending_          |
| API latency p50 / p95 / p99                 | 63 / 122 / 255 ms                      | _pending_          |
| 5xx count                                   | **109** (Lambda throttling, see below) | _pending_          |
| Invariants I1–I5                            | all PASS, DLQs empty                   | _pending_          |
| Actual AWS cost (Cost Explorer, +24 h)      | _pending_                              | _pending_          |
| Report files                                | `reports/2026-12-21T17-28-08-220Z-*`   | _pending_          |

**Measured account limits** (from `npm run quotas`; spec §8.2): Step Functions StartExecution
rate/burst in ap-south-1: 150 per second refill, bucket size 800 (measured 2026-12-21).
Lambda concurrent executions: **10** for the whole account (AWS starts new accounts with reduced
quotas). API Gateway account throttle: 10,000 rate, 5,000 burst.

**What the 500-request run showed (2026-12-21).** The correctness checks all held: no oversell
(500 sold of 500), every confirmed booking paid with exact tickets, no stuck holds, no
duplicate bookings, empty DLQs, and 0 failed, timed-out or aborted saga executions. The k6
thresholds **failed**, however: 109 requests (21.8%) got a 5xx. CloudWatch shows
`SubmitBooking` was throttled exactly 109 times. With only 10 concurrent executions shared by
every function, the backend Lambdas (payment 152 throttles, ticket generator 153, notifier 135) took the slots while the rush was arriving. The backend retried its own throttles
(saga `Lambda.TooManyRequestsException` retries, EventBridge retries), which is why the
invariants still held, but an API request has no retry, so it failed. The other errors in
the run were expected: 20 fake-payment errors are the configured declines and timeouts, and 5
`TransactionConflictException`s in the reserve-failure inspector were absorbed by its retry.
A fair 10,000-request run needs the Lambda concurrency quota raised first; on this account
that requires leaving the AWS Free plan, which is the account owner's decision.

## 6. Design decisions

Short ADRs in [docs/decisions.md](docs/decisions.md): counters vs seats, the explicit
`available` counter, separate tables, Standard vs Express, Pipes without execution names,
username as userId, conflict-aware reservation, void-before-release, IAM exceptions, the sparse
status index, and the CI role split.

## 7. Deploy, test, destroy

### Prerequisites

- Node.js 22+, npm, [k6](https://grafana.com/docs/k6/latest/set-up/install-k6/),
  [gitleaks](https://github.com/gitleaks/gitleaks), AWS CLI v2.
- An AWS CLI profile named **`surgetix`** for region **ap-south-1**
  (`aws configure sso --profile surgetix`). Every script uses it automatically. Keys never go in this repo.

### One-time setup

```bash
npm ci                                   # also installs the gitleaks pre-commit hook
# Put real addresses into config/dev.json (alertEmail, sesFromEmail), then:
npm run bootstrap                        # cdk bootstrap aws://<account>/ap-south-1
npm run quotas                           # read real limits (Lambda concurrency!) before load tests
```

In the SES console (ap-south-1), **verify** the sender address and every recipient you want to
receive e-mails at (sandbox mode).

### Deploy

```bash
npm run deploy      # preflight (refuses REPLACE_ME e-mails) + cdk deploy of all SurgeTix-dev-* stacks
```

Confirm the SNS subscription e-mail. The budget (Guardrails stack) is part of this deploy.

### Test

```bash
npm test                    # unit tests, no AWS
npm run test:int            # integration tests against the deployed dev stage (spec §10.2)

npm run loadtest:dryrun     # validates the k6 script against a local mock (no AWS, no cost)
npm run loadtest:setup -- --users 200 --capacity 500
npm run loadtest:run  -- --total 500             # smoke run: k6 → settle → invariant report
npm run estimate      -- --total 10000           # cost estimate (prices in scripts/prices.ts)
npm run loadtest:setup -- --users 200 --capacity 500   # fresh event + tokens
npm run loadtest:run  -- --total 10000 --yes     # only after the smoke run passed
npm run loadtest:teardown
```

### CI/CD (GitHub Actions + OIDC, no stored keys)

```bash
npm run deploy:cicd   # OIDC provider + deploy role (may only assume cdk-* roles) + int-test role
```

Then in GitHub → Settings → Secrets and variables → Actions → **Secrets**:
`AWS_DEPLOY_ROLE_ARN`, `AWS_INT_TEST_ROLE_ARN`, `SURGETIX_ALERT_EMAIL`, `SURGETIX_SES_FROM_EMAIL`.
None is an AWS credential (OIDC means no key is stored in GitHub). They are secrets only because
Actions logs of a public repo are public and only secrets are masked there. For the same reason
the workflow masks the account ID and prints only stack status lines from `cdk deploy`. Pull requests run `ci.yml` (lint, typecheck, tests, synth, gitleaks).
Pushes to `main` run `deploy.yml` (deploy, then integration tests).

### Destroy

```bash
npm run destroy             # deletes every SurgeTix stack (dev data is DESTROY, buckets auto-empty)
npm run verify:destroyed    # proves no stacks / project=surgetix resources / log groups remain
```

Check the bill in Cost Explorer 24 hours later.

## 8. Known limitations

- **General admission only.** No seat map (a stretch goal; it would need one item per seat).
- **Hot item.** All bookings for one event write to one DynamoDB item (~1,000 WCU/s partition
  ceiling). The queue keeps the saga below it, and conflicts are retried; a much bigger sale
  would shard the counter.
- **SES sandbox.** Only verified recipients get e-mail (~200/day). Load-test users are skipped.
- **Presigned links in e-mails** are signed with the Lambda's temporary credentials and can stop
  working before their nominal 24 h. `GET /bookings/{id}` always returns fresh links.
- **Single region** (ap-south-1). No multi-region failover.
- **Simulated payments.** The provider is a Lambda with configurable decline/timeout rates.
- **At-least-once e-mails.** EventBridge may deliver twice, so a user can rarely get a duplicate
  e-mail. Ticket files are overwritten idempotently.

## 9. Resume bullet (fill only from real results)

> Built a serverless flash-sale booking system on AWS (API Gateway, SQS, Step Functions saga,
> DynamoDB transactions, EventBridge, CDK, GitHub OIDC CI/CD). It handled **&lt;N&gt;** concurrent
> booking attempts for **&lt;C&gt;** tickets with zero overselling and zero lost payments, verified
> by an automated invariant checker.

`<N>` and `<C>` come from the committed reports in [reports/](reports/); leave them unfilled until then.

---

### Repository layout

```
infra/          CDK app (bin/app.ts) and stacks: guardrails, auth, data, booking, api, monitoring, cicd
services/       one folder per Lambda + shared/ (types, zod schemas, errors, bookingId, AWS helpers)
tests/          unit/ (no AWS, incl. ASL simulator) and integration/ (deployed dev stage)
loadtest/       setup, k6 rush.js, run (k6 → settle → check), teardown, local dry run
scripts/        invariant checker, cost estimate + prices, verify-destroyed, quotas, preflight
docs/           architecture.md (Mermaid) and decisions.md (ADRs)
reports/        generated test reports (final ones are committed)
```
