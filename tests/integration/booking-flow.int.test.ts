/**
 * Integration tests against the DEPLOYED dev stage (spec §10.2): npm run test:int
 * Requires: npm run deploy (writes cdk-outputs.json) and the `surgetix` AWS profile
 * locally, or the CI integration-test role in GitHub Actions.
 */
import { randomUUID } from 'node:crypto';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  GetCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { HeadObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ADMIN_GROUP,
  deriveBookingId,
  type BookingItem,
  type EventItem,
  type PaymentItem,
  type TicketItem,
} from '@surgetix/shared';
import { applyAwsProfile } from '../../scripts/lib/aws-env';
import { SurgeTixApi } from '../../scripts/lib/api-client';
import { createUser, deleteUser, generatePassword, login } from '../../scripts/lib/cognito-users';
import { runCheck } from '../../scripts/lib/checker';
import { loadOutputs, type DeployedOutputs } from '../../scripts/lib/outputs';

applyAwsProfile();

const run = Date.now().toString(36);
const users = {
  admin: `test-admin-${run}`,
  // test-success-: always approved, so the happy path is not hit by the random 10% decline.
  alice: `test-success-${run}`,
  decliner: `test-decline-${run}`,
  slow: `test-slow-${run}`,
};
const tokens: Record<keyof typeof users, string> = { admin: '', alice: '', decliner: '', slow: '' };

let out: DeployedOutputs;
let api: SurgeTixApi;
let ddb: DynamoDBDocumentClient;
let eventId: string; // capacity 5: main flow
let expiryEventId: string; // capacity 3: hold-expiry edge cases
const confirmedBookingIds: string[] = [];

const key = (): string => `it-${randomUUID()}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function poll<T>(
  fn: () => Promise<T>,
  done: (v: T) => boolean,
  timeoutMs = 120_000,
  everyMs = 2_000,
): Promise<T> {
  const start = Date.now();
  let last = await fn();
  while (!done(last)) {
    if (Date.now() - start > timeoutMs)
      throw new Error(`Timed out waiting; last value: ${JSON.stringify(last)}`);
    await sleep(everyMs);
    last = await fn();
  }
  return last;
}

const getEventItem = async (id: string) =>
  (
    await ddb.send(
      new GetCommand({ TableName: out.eventsTable, Key: { eventId: id }, ConsistentRead: true }),
    )
  ).Item as EventItem;
const getBookingItem = async (id: string) =>
  (
    await ddb.send(
      new GetCommand({
        TableName: out.bookingsTable,
        Key: { bookingId: id },
        ConsistentRead: true,
      }),
    )
  ).Item as BookingItem | undefined;
const ticketsFor = async (bookingId: string) =>
  ((
    await ddb.send(
      new QueryCommand({
        TableName: out.ticketsTable,
        IndexName: 'byBooking',
        KeyConditionExpression: 'bookingId = :b',
        ExpressionAttributeValues: { ':b': bookingId },
      }),
    )
  ).Items ?? []) as TicketItem[];
const pollStatus = (token: string, bookingId: string, isDone: (s: string) => boolean) =>
  poll(
    async () => (await api.getBooking(token, bookingId)).body,
    (b) => isDone(String(b.status)),
  );

async function createEvent(capacity: number): Promise<string> {
  const res = await api.createEvent(tokens.admin, {
    name: `Integration ${run} cap ${capacity}`,
    venue: 'Test Hall',
    startsAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
    saleOpensAt: new Date(Date.now() - 60_000).toISOString(),
    capacity,
    maxPerBooking: 4,
  });
  expect(res.status).toBe(201);
  return String(res.body.eventId);
}

async function invokeSweeper(): Promise<{ releasedHolds: number; expiredPending: number }> {
  const res = await new LambdaClient({}).send(
    new InvokeCommand({
      FunctionName: out.holdSweeperFunctionName,
      InvocationType: 'RequestResponse',
    }),
  );
  expect(res.FunctionError).toBeUndefined();
  return JSON.parse(Buffer.from(res.Payload ?? []).toString()) as {
    releasedHolds: number;
    expiredPending: number;
  };
}

beforeAll(async () => {
  out = await loadOutputs();
  api = new SurgeTixApi(out.apiUrl);
  ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
  for (const [role, username] of Object.entries(users) as [keyof typeof users, string][]) {
    const password = generatePassword();
    await createUser(out.userPoolId, username, password, {
      groups: role === 'admin' ? [ADMIN_GROUP] : [],
    });
    tokens[role] = await login(out.userPoolClientId, username, password);
  }
  eventId = await createEvent(5);
  expiryEventId = await createEvent(3);
});

afterAll(async () => {
  if (!out) return;
  for (const username of Object.values(users)) await deleteUser(out.userPoolId, username);
});

describe('SurgeTix booking flow (deployed dev stage)', () => {
  const firstKey = key();
  let firstBookingId = '';

  it('rejects unauthenticated booking requests', async () => {
    const res = await api.book('', eventId, 1, key());
    expect(res.status).toBe(401);
  });

  it('1-2. books 2 tickets -> CONFIRMED, tickets in DynamoDB and S3', async () => {
    const res = await api.book(tokens.alice, eventId, 2, firstKey);
    expect(res.status).toBe(202);
    firstBookingId = String(res.body.bookingId);
    expect(firstBookingId).toBe(deriveBookingId(users.alice, firstKey));

    const booking = await pollStatus(tokens.alice, firstBookingId, (s) => s === 'CONFIRMED');
    expect(booking.ticketIds).toEqual([`${firstBookingId}#1`, `${firstBookingId}#2`]);
    confirmedBookingIds.push(firstBookingId);

    const tickets = await poll(
      () => ticketsFor(firstBookingId),
      (t) => t.length === 2 && t.every((x) => x.s3Key),
    );
    const s3 = new S3Client({});
    for (const t of tickets) {
      for (const ext of ['json', 'png']) {
        await s3.send(
          new HeadObjectCommand({ Bucket: out.ticketsBucket, Key: `${t.s3Key}.${ext}` }),
        );
      }
    }
    const withLinks = await api.getBooking(tokens.alice, firstBookingId);
    expect((withLinks.body.tickets as unknown[]).length).toBe(2);
  });

  it('3. same Idempotency-Key -> same bookingId, still exactly 2 tickets', async () => {
    const res = await api.book(tokens.alice, eventId, 2, firstKey);
    expect(res.status).toBe(200);
    expect(res.body.bookingId).toBe(firstBookingId);
    expect(await ticketsFor(firstBookingId)).toHaveLength(2);
  });

  it('other users cannot see the booking', async () => {
    expect((await api.getBooking(tokens.decliner, firstBookingId)).status).toBe(404);
  });

  it('4. a declined payment ends FAILED_PAYMENT and heldCount goes back down', async () => {
    const res = await api.book(tokens.decliner, eventId, 1, key());
    expect(res.status).toBe(202);
    const booking = await pollStatus(
      tokens.decliner,
      String(res.body.bookingId),
      (s) => s === 'FAILED_PAYMENT',
    );
    expect(booking.failureReason).toBe('PAYMENT_DECLINED');
    const ev = await poll(
      () => getEventItem(eventId),
      (e) => e.heldCount === 0,
    );
    expect(ev).toMatchObject({ soldCount: 2, heldCount: 0, available: 3 });
  });

  it('5. books the last 3 -> CONFIRMED (5/5), then one more is SOLD_OUT', async () => {
    const res = await api.book(tokens.alice, eventId, 3, key());
    expect(res.status).toBe(202);
    await pollStatus(tokens.alice, String(res.body.bookingId), (s) => s === 'CONFIRMED');
    confirmedBookingIds.push(String(res.body.bookingId));
    expect(await getEventItem(eventId)).toMatchObject({ soldCount: 5, heldCount: 0, available: 0 });

    const extra = await api.book(tokens.alice, eventId, 1, key());
    if (extra.status === 409) {
      expect(extra.body).toMatchObject({ error: { code: 'SOLD_OUT' } });
    } else {
      expect(extra.status).toBe(202);
      const b = await pollStatus(
        tokens.alice,
        String(extra.body.bookingId),
        (s) => s !== 'PENDING',
      );
      expect(b.status).toBe('REJECTED_SOLD_OUT');
    }
    // Once the saga has seen the event full, the fast-reject flag is up.
    const flagged = await poll(
      () => getEventItem(eventId),
      (e) => e.soldOut === true,
      30_000,
    );
    expect(flagged.soldOut).toBe(true);
  });

  it('6. an expired HELD booking is released by the sweeper', async () => {
    const idemKey = key();
    const bookingId = deriveBookingId(users.alice, idemKey);
    const now = Date.now();
    // Simulate a hold whose saga died: hold 1 ticket and write a HELD booking, atomically.
    await ddb.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            Update: {
              TableName: out.eventsTable,
              Key: { eventId: expiryEventId },
              UpdateExpression: 'SET heldCount = heldCount + :q, available = available - :q',
              ConditionExpression: 'available >= :q',
              ExpressionAttributeValues: { ':q': 1 },
            },
          },
          {
            Put: {
              TableName: out.bookingsTable,
              Item: {
                bookingId,
                userId: users.alice,
                eventId: expiryEventId,
                quantity: 1,
                status: 'HELD',
                idempotencyKey: idemKey,
                createdAt: new Date(now - 11 * 60_000).toISOString(),
                updatedAt: new Date(now - 11 * 60_000).toISOString(),
                holdExpiresAt: new Date(now - 60_000).toISOString(),
              } satisfies BookingItem,
              ConditionExpression: 'attribute_not_exists(bookingId)',
            },
          },
        ],
      }),
    );
    expect((await getEventItem(expiryEventId)).heldCount).toBe(1);

    const result = await invokeSweeper();
    expect(result.releasedHolds).toBeGreaterThanOrEqual(1);
    expect(await getBookingItem(bookingId)).toMatchObject({
      status: 'EXPIRED',
      failureReason: 'HOLD_EXPIRED',
    });
    expect(await getEventItem(expiryEventId)).toMatchObject({
      heldCount: 0,
      available: 3,
      soldOut: false,
    });
  });

  it('edge case: payment succeeds after the hold expired -> refunded, FAILED_PAYMENT, inventory intact', async () => {
    // test-slow-* users make the fake provider take ~20 s, leaving time to expire the hold.
    const res = await api.book(tokens.slow, expiryEventId, 1, key());
    expect(res.status).toBe(202);
    const bookingId = String(res.body.bookingId);
    await poll(
      () => getBookingItem(bookingId),
      (b) => b?.status === 'HELD',
      15_000,
      500,
    );

    await ddb.send(
      new UpdateCommand({
        TableName: out.bookingsTable,
        Key: { bookingId },
        UpdateExpression: 'SET holdExpiresAt = :past',
        ConditionExpression: '#s = :held',
        ExpressionAttributeNames: { '#s': 'status' },
        ExpressionAttributeValues: {
          ':past': new Date(Date.now() - 1000).toISOString(),
          ':held': 'HELD',
        },
      }),
    );
    await invokeSweeper();
    expect((await getBookingItem(bookingId))?.status).toBe('EXPIRED');

    const final = await poll(
      () => getBookingItem(bookingId),
      (b) => b?.status === 'FAILED_PAYMENT',
      90_000,
    );
    expect(final).toMatchObject({ failureReason: 'HOLD_EXPIRED_REFUNDED' });
    const payment = (
      await ddb.send(
        new GetCommand({ TableName: out.paymentsTable, Key: { bookingId }, ConsistentRead: true }),
      )
    ).Item as PaymentItem;
    expect(payment.refunded).toBe(true);
    expect(await getEventItem(expiryEventId)).toMatchObject({
      heldCount: 0,
      soldCount: 0,
      available: 3,
    });
  });

  it("GET /me/bookings lists the caller's bookings", async () => {
    const res = await api.myBookings(tokens.alice);
    expect(res.status).toBe(200);
    const ids = (res.body.bookings as { bookingId: string }[]).map((b) => b.bookingId);
    for (const id of confirmedBookingIds) expect(ids).toContain(id);
  });

  it('public GET /events/{id} shows availability without auth', async () => {
    const res = await api.getEvent(eventId);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ capacity: 5, available: 0, soldOut: true });
  });

  it('7. the invariant checker passes for both events', async () => {
    for (const id of [eventId, expiryEventId]) {
      const { report } = await runCheck(out, id);
      const failed = report.checks.filter((c) => !c.pass);
      expect(failed, JSON.stringify(failed, null, 2)).toEqual([]);
    }
  });
});
