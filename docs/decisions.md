# Design decisions (short ADRs)

Each entry: the context, the decision, and what it costs. Where the build deviates from
`SURGETIX_SPEC.md`, the entry says so and explains why.

---

## ADR-001: Inventory counters, not one row per seat

**Context.** v1 is general admission: you buy a _quantity_ for an event. A flash sale hammers
one event at the same instant.

**Decision.** One item per event in the `Events` table holds `capacity`, `soldCount`,
`heldCount` and `available`. Reserving is one conditional update inside a transaction.
DynamoDB evaluates the condition and the write atomically, so two concurrent buyers can never
both take the last ticket.

**Trade-off.** All writes for an event hit a single item, i.e. a single partition, which has a
write ceiling of roughly 1,000 WCU/s. The SQS buffer and the Pipe's controlled hand-off to the
saga keep the write rate below that ceiling instead of letting the burst reach DynamoDB
directly. A seat map would need one item per seat (stretch goal).

## ADR-002: An explicit `available` counter (deviation from spec §8.3)

**Context.** The spec writes the reserve guard as `soldCount + heldCount + :q <= capacity`.
DynamoDB condition expressions **cannot do arithmetic**, so that expression is rejected by the API.

**Decision.** Store `available = capacity - soldCount - heldCount` as its own attribute and
maintain it in every transition:

| Transition       | Update                                                | Condition                            |
| ---------------- | ----------------------------------------------------- | ------------------------------------ |
| Reserve          | `heldCount += q`, `available -= q`                    | `available >= :q`                    |
| Confirm          | `heldCount -= q`, `soldCount += q`                    | `heldCount >= :q`                    |
| Release / expire | `heldCount -= q`, `available += q`, `soldOut = false` | `heldCount >= :q`                    |
| Mark sold out    | `soldOut = true`                                      | `available <= 0 AND soldOut = false` |

The invariant checker verifies `available == capacity - soldCount - heldCount` (part of I1),
so any drift would be caught.

## ADR-003: Separate tables instead of single-table design

**Decision.** `Events`, `Bookings`, `Tickets`, plus `Payments` owned by the fake payment
provider (the spec lists it in §8.4). Each table holds one kind of thing.

**Why.** Clarity for readers and for the invariant checker. There are few access patterns
(by id, by user, by status + hold expiry, tickets by booking), so single-table design would add
cleverness without a meaningful saving. A transaction can span tables, so atomicity is unchanged.

## ADR-004: Step Functions Standard, not Express

**Decision.** Standard workflow, 5-minute execution timeout.

**Why.** Standard gives exactly-once state transitions, a 90-day execution history (each
booking's path is inspectable in the console) and native `.waitForTaskToken`/long waits if
payment ever became asynchronous. Express is cheaper per execution at high volume but only
at-least-once. For a saga that moves money, the stronger semantics are worth more than the
cost. A Standard-vs-Express comparison run is a stretch goal.

## ADR-005: EventBridge Pipes: batch size 1, FIRE_AND_FORGET, no execution names

**Context.** The spec wanted `execution name = bookingId` for workflow-level idempotency.
EventBridge Pipes **cannot set the execution name**: the Step Functions target only accepts
`InvocationType`. Pipes also start **one execution per batch**.

**Decision.**

- Batch size **1** (enforced in the config schema): one booking per execution.
- `FIRE_AND_FORGET`: async `StartExecution`, so the Pipe is never blocked by a running saga.
- Workflow-level idempotency comes from the first saga step instead. `ReserveTickets` moves
  the booking `PENDING -> HELD` with the condition `#s = :pending`. A duplicate execution
  (SQS is at-least-once) fails that condition, the inspector sees the booking is past
  `PENDING`, and the execution ends in `AlreadyHandled` without touching inventory or money.
- The saga's first state normalizes all shapes Pipes may deliver (a record or a one-element
  array; a JSON-string or already-parsed body).
- **No input template** (found on the first real deploy, 2026-12-21). The original
  `inputTemplate: '<$.body>'` made Pipes render the parsed body with unquoted keys, and every
  `StartExecution` failed with `InvalidExecutionInput` ("was expecting double-quote to start
  field name"), so all bookings stayed `PENDING` and the messages went to the DLQ. The Pipe
  now passes the raw record batch and `NormalizeInput` parses `body` with `$parse`.

**Alternative considered.** An SQS-triggered "starter" Lambda that calls `StartExecution` with
`name = bookingId`. It gives name-based dedup, but it is glue code: exactly what Pipes exist
to remove. With the conditional transition, the name would add nothing to correctness.

## ADR-006: userId = Cognito username, not `sub` (deviation from spec §8.1)

**Context.** The spec reads `userId` from `sub`, but also relies on readable userIds:
`test-decline-*` and `test-timeout-*` (fake payment overrides) and `loadtest-*` (notifier
skips e-mail). `sub` is a random UUID, so those prefixes could never appear.

**Decision.** userId = the `cognito:username` claim. It is unique and immutable in the pool.
Users sign in with username **or** e-mail (e-mail sign-in is kept as an alias).
The test overrides only work when `allowTestOverrides` is true (dev only, false in
`config/prod.json`). Two prefixes were added beyond the spec: `test-slow-*` (the provider
takes ~20 s, to test a payment that lands after the hold expired) and `test-success-*`
(always approved). The second was added after a CI run failed because the happy-path test
user hit the dev config's random 10% decline; tests that expect `CONFIRMED` must not depend
on chance.

## ADR-007: A reserve failure is not always "sold out"

**Context.** `TransactWriteItems` is cancelled both when the condition fails (sold out,
duplicate) and on a `TransactionConflict`, i.e. another transaction touching the same hot
event item at the same moment. In a flash sale, conflicts are expected.

**Decision.** The `reserveFailureInspector` Lambda decides from the **current state**, not by
parsing error strings:

- booking no longer `PENDING`: duplicate run, `NOOP`
- event missing / quantity not allowed: `REJECTED_INVALID`
- `available < quantity`: `REJECTED_SOLD_OUT` (and raise the `soldOut` fast-reject flag
  atomically if the event is really full)
- otherwise the condition would have passed, so it was a conflict: `RETRY` after a
  jittered backoff (1..2^attempt s, max 8 s), up to 8 attempts. Then `GAVE_UP`: the booking
  becomes `EXPIRED` with reason `RESERVE_CONTENTION`. Nothing was held, so no compensation.

For the same reason `ConfirmBooking` retries **10** times with full jitter (the spec said 5).
Confirm also touches the hot item, and a paid booking must not be lost.

## ADR-008: Void payment before releasing tickets

**Decision.** Every compensation path calls the provider's idempotent `refund` ("void if
charged") before `ReleaseTickets`. After a clean decline it is a no-op. It protects the
**no lost money** guarantee against ambiguous failures: a timeout or crash _after_ the
provider charged, or `MarkPaid` failing after a successful charge.

The spec's special case is also handled. If payment succeeds but the sweeper already expired
the hold, `MarkPaid`'s condition fails. The saga then refunds and marks the booking
`FAILED_PAYMENT` / `HOLD_EXPIRED_REFUNDED`; the sweeper has already released the tickets.

## ADR-009: IAM wildcard exceptions

Every function has its own role built with CDK `grant*` calls on specific ARNs. The only
`Resource: "*"` statements are for actions AWS does not support at resource level:

- `xray:PutTraceSegments`, `xray:PutTelemetryRecords` (Lambda and Step Functions tracing)
- `logs:CreateLogDelivery` and related log-delivery actions (Step Functions logging)

SES is the one scoped wildcard: `ses:SendEmail` on `identity/*`, because in the sandbox SES
authorizes against the _recipient_ identity too and recipients are not known in advance.
It is restricted with the condition `ses:FromAddress = <configured sender>`.
A unit test fails if any other `"*"` resource appears.

## ADR-010: A sparse status GSI and a processing deadline for PENDING

**Decision.** `holdExpiresAt` is set when a booking is created (as a _processing deadline_,
default 10 minutes) and overwritten with the real hold expiry when tickets are held. It is
**removed** on every final status. Consequences:

- The `byStatusHoldExpiry` GSI only contains in-flight bookings (sparse), so it stays small
  and most status changes do not write to it twice.
- The sweeper also expires `PENDING` bookings that never reached the saga (e.g. the message
  went to the DLQ). Invariant I3 then holds even when the queue path fails. A late saga for
  such a booking fails its `PENDING -> HELD` condition and becomes a no-op.

## ADR-011: Bundle the AWS SDK into each Lambda

The Node.js runtime ships an SDK, but its version moves underneath you. Bundling (esbuild,
minified, arm64) pins the exact versions the unit tests ran against. The cost is a larger
bundle (~1.2 MB including the X-Ray SDK used by Powertools Tracer).

## ADR-012: JSONata state machine, tested by simulation

The saga is written with CDK constructs in JSONata mode with workflow variables (`$req`,
`$paymentId`, `$ticketIds`, `$failureReason`). This avoids JSONPath's `ResultPath`
gymnastics and allows date math (hold expiry) and the dynamic ticket list in a single
transaction. To test it without AWS, `tests/unit/helpers/asl-simulator.ts` executes the
**synthesized** definition, evaluating each JSONata expression with the `jsonata` library
against mocked task results. Every path is covered (happy, sold out, conflict retry,
duplicate, decline, timeout, expired hold, confirm failure, compensation failure).

## ADR-013: CI uses two OIDC roles; no GitHub environments

- `surgetix-github-deploy` may **only** assume the CDK bootstrap roles (`cdk-*`), as the spec requires.
- Integration tests need data-plane access (Cognito admin, DynamoDB, invoke the sweeper),
  so they use a **separate** least-privilege role scoped to this stage's resources.
- Both trust only `repo:rohitreddy-github@178769623/surgetix-aws-serverless-ticket-booking@1506024073:ref:refs/heads/main` (GitHub's immutable subject format: owner and repo IDs are pinned, so a re-created repo with the same name cannot assume the roles; the first CI run failed until the trust used this form). Jobs do not use a
  GitHub `environment:`, because that changes the OIDC `sub` claim and would break the trust.

## ADR-014: Smaller deviations

- **ESLint flat config** (`eslint.config.mjs`) instead of `.eslintrc`: ESLint 9+ dropped the legacy format.
- **Account-wide budget.** Filtering the budget by the `project` tag requires activating
  cost-allocation tags in the billing console (~24 h delay). Alerting on _all_ spend is the
  safer guard for a borrowed account.
- **Idempotency-Key may not contain `:`.** The id hashes `userId + ":" + key` and Cognito
  usernames may contain `:`. Banning it in keys keeps the derivation injective, so two
  users can never collide.
- **k6 threshold.** The spec's `http_req_failed{expected_response:false} < 1%` is
  degenerate: that sub-metric only contains failures. The script marks 200/202/409 as
  expected and uses `http_req_failed < 1%`, plus `status_5xx count < 1`.
- **Load-test token file** `loadtest/.tokens.json` is git-ignored; passwords never touch disk.
