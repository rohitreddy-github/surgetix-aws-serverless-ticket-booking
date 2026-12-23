# SurgeTix

**A serverless flash-sale ticketing backend on AWS that never oversells, never loses a payment,
and never strands inventory, even when thousands of people hit "buy" at the same second.**

> **Status:** built and tested on a dev stage in ap-south-1 (2026-12-21 to 23). 119 unit tests
> (incl. a simulation of every saga path) and 11 integration tests against the real stage passed,
> and a real confirmation e-mail was received. A 10,000-request load test sold exactly 500 of 500
> tickets with 0 errors and every invariant passing. Pushes to `main` deployed through GitHub
> OIDC (no stored AWS keys) and ran the integration tests. The stack was then destroyed to keep
> the bill at zero; `npm run deploy` recreates it in about 15 minutes.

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

| #      | Invariant                                                           | Enforced by                                                                                                                                                                                                                                                                                        | Where                                                                                                                                                           |
| ------ | ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **I1** | No oversell: `sold + held <= capacity`                              | `ReserveTickets` is one DynamoDB transaction whose event update carries `ConditionExpression: available >= :q`. DynamoDB conditions can't do arithmetic, so `available` is its own counter, kept in step by every transition ([ADR-002](docs/decisions.md#adr-002-an-explicit-available-counter)). | [booking-saga.ts](infra/lib/saga/booking-saga.ts) `ReserveTickets`                                                                                              |
| **I2** | `CONFIRMED` ⇔ payment succeeded, with exactly `quantity` tickets    | `ConfirmBooking` moves the counters, flips the booking `PAID → CONFIRMED` and **puts the ticket rows in the same transaction**: all or nothing. Every failure path first calls an idempotent _void/refund_, then releases. A payment that lands after the hold expired is refunded.                | `ConfirmBooking`, `VoidPayment`, `RefundExpiredHold` in [booking-saga.ts](infra/lib/saga/booking-saga.ts); [fake-payment](services/fake-payment/src/handler.ts) |
| **I3** | Every booking final within 15 min, no stuck holds                   | 10-minute holds + the **hold sweeper** every 5 minutes, which releases expired holds atomically and also expires bookings that never reached the saga. Both are conditional, so a race with the saga is safe.                                                                                      | [hold-sweeper](services/hold-sweeper/src/handler.ts)                                                                                                            |
| **I4** | Idempotency                                                         | `bookingId = sha256(userId:Idempotency-Key)[:26]` + `PutItem ... attribute_not_exists`: a retry maps to the same booking. The saga's first write is conditional on `PENDING`, so duplicate executions are no-ops. The payment provider is idempotent per booking.                                  | [booking-id.ts](services/shared/src/booking-id.ts), [submit-booking](services/submit-booking/src/handler.ts)                                                    |
| **I5** | Conservation: `Σ confirmed quantity == soldCount`, `heldCount == 0` | Follows from I1–I3 and is checked independently.                                                                                                                                                                                                                                                   | [invariants.ts](scripts/lib/invariants.ts)                                                                                                                      |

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

All numbers come from real runs on the deployed dev stage in ap-south-1; each run's full
report is in [`reports/`](reports/).

### 10,000 booking attempts for 500 tickets

| Metric                                      | Result                                         |
| ------------------------------------------- | ---------------------------------------------- |
| Total requests                              | 10,000 (steady 5 rps, 35 min; settled in 16 s) |
| Accepted (202)                              | 236                                            |
| Tickets sold / capacity                     | **500 / 500**                                  |
| Rejected sold out (409 + REJECTED_SOLD_OUT) | 8,744 + 21                                     |
| Failed payments (compensated)               | 19                                             |
| Duplicates sent / caught                    | **1,020 / 1,020** (0 mismatches)               |
| API latency p50 / p95 / p99                 | 59 / 112 / 305 ms                              |
| 5xx                                         | **0**                                          |
| Invariants I1–I5, DLQs                      | **all PASS**, DLQs empty                       |
| Report                                      | `reports/2026-12-22T08-04-00-837Z-*`           |

### Flash-sale rush (30 s: 10 s ramp, 20 s hold, 500 tickets)

| Requests | Peak rps | 5xx | Invariants I1–I5 | Report                               |
| -------- | -------- | --- | ---------------- | ------------------------------------ |
| 150      | 7        | 0   | PASS             | `reports/2026-12-22T07-21-52-644Z-*` |
| 200      | 9        | 1   | PASS             | `reports/2026-12-22T07-27-40-790Z-*` |
| 250      | 11       | 12  | PASS             | `reports/2026-12-22T07-24-09-881Z-*` |
| 350      | 15       | 32  | PASS             | `reports/2026-12-22T07-25-48-500Z-*` |
| 500      | 21       | 109 | PASS             | `reports/2026-12-21T17-28-08-220Z-*` |

No run oversold or lost a booking. The 5xx above 7 rps are Lambda throttles at the API: the
dev account has a Lambda concurrency quota of 10 shared by all functions (AWS's default is
1,000). The backend retries its own throttles, which is why the invariants held in every run.

**Measured account limits** (`npm run quotas`, 2026-12-21): Step Functions StartExecution 150/s
refill, bucket 800; Lambda concurrent executions 10; API Gateway 10,000 rps, burst 5,000.

**Cost** (Cost Explorer, 2026-12-21 and 22: every deploy, the integration tests, CI and all of
the load runs above): **$0.35** of usage, all covered by AWS credits, so **$0.00 billed**.

| Service        | Usage cost |
| -------------- | ---------- |
| Step Functions | $0.24      |
| API Gateway    | $0.04      |
| DynamoDB       | $0.03      |
| S3             | $0.03      |
| SES            | $0.01      |
| EventBridge    | <$0.01     |
| **Total**      | **$0.35**  |

Lambda, SQS, Cognito, X-Ray, SNS, KMS and CloudWatch stayed inside the free tier. The figures
are account-wide (the account runs only SurgeTix) and remain AWS estimates until the month closes.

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
npm run test:int            # integration tests against the deployed dev stage
npm run demo                # 60 s walkthrough: booking, retry, declined card, sell-out, invariants
npm run smoke:email -- --to <verified-address>   # one real confirmation e-mail with ticket links

npm run loadtest:dryrun     # validates the k6 script against a local mock (no AWS, no cost)
npm run loadtest:setup -- --users 200 --capacity 500
npm run loadtest:run  -- --total 500             # smoke run: k6 → settle → invariant report
npm run estimate      -- --total 10000           # cost estimate (prices in scripts/prices.ts)
npm run loadtest:setup -- --users 200 --capacity 500   # fresh event + tokens
npm run loadtest:run  -- --total 10000 --hold 2100 --yes   # steady ~5 rps; only after the smoke run passed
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
