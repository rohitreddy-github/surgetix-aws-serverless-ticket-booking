import { beforeAll, describe, expect, it } from 'vitest';
import { TaskFailure, simulate, type TaskMock } from './helpers/asl-simulator';
import { sagaDefinition, type AslDefinition } from './helpers/synth';

let def: AslDefinition;
beforeAll(() => {
  def = sagaDefinition();
});

const request = { bookingId: 'b'.repeat(26), eventId: 'EVT1', userId: 'alice', quantity: 3 };
const ok = (): unknown => ({});
const fail =
  (error: string): TaskMock =>
  () => {
    throw new TaskFailure(error);
  };
const lambda =
  (payload: unknown): TaskMock =>
  () => ({ Payload: payload, StatusCode: 200 });

/** Mocks for a fully successful run; override per test. */
function happyMocks(overrides: Record<string, TaskMock> = {}): Record<string, TaskMock> {
  return {
    ReserveTickets: ok,
    ProcessPayment: lambda({ paymentId: 'pay_123', amount: 7500 }),
    MarkPaid: ok,
    ConfirmBooking: ok,
    PublishConfirmed: () => ({ FailedEntryCount: 0 }),
    PublishFailed: () => ({ FailedEntryCount: 0 }),
    VoidPayment: lambda({ refunded: false }),
    ReleaseTickets: ok,
    RefundExpiredHold: lambda({ refunded: true }),
    MarkRefunded: ok,
    RecordConfirmFailure: ok,
    RecordCompensationFailure: ok,
    ...overrides,
  };
}

type TransactArgs = { TransactItems: Record<string, Record<string, unknown>>[] };
type PutEventsArgs = { Entries: { Detail: Record<string, unknown>; DetailType: string }[] };

describe('BookingSaga definition (static)', () => {
  it('is a JSONata workflow with a 5-minute timeout', () => {
    expect(def.QueryLanguage).toBe('JSONata');
    expect(def.TimeoutSeconds).toBe(300);
    expect(def.StartAt).toBe('NormalizeInput');
  });

  it('never retries PaymentDeclined, retries PaymentProviderTimeout exactly 2 times', () => {
    const retry = def.States.ProcessPayment!.Retry ?? [];
    expect(retry.some((r) => r.ErrorEquals.includes('PaymentDeclined'))).toBe(false);
    expect(retry.some((r) => r.ErrorEquals.includes('States.ALL'))).toBe(false);
    const timeout = retry.find((r) => r.ErrorEquals.includes('PaymentProviderTimeout'));
    expect(timeout).toMatchObject({ MaxAttempts: 2, IntervalSeconds: 1, BackoffRate: 2 });
  });

  it('uses direct DynamoDB SDK integrations (no Lambda) for reserve, mark paid, confirm, release', () => {
    expect(def.States.ReserveTickets!.Resource).toContain('aws-sdk:dynamodb:transactWriteItems');
    expect(def.States.MarkPaid!.Resource).toContain('aws-sdk:dynamodb:updateItem');
    expect(def.States.ConfirmBooking!.Resource).toContain('aws-sdk:dynamodb:transactWriteItems');
    expect(def.States.ReleaseTickets!.Resource).toContain('aws-sdk:dynamodb:transactWriteItems');
  });

  it('uses Step Functions SDK field casing for DynamoDB values (Bool, not BOOL)', () => {
    // Step Functions SDK integrations PascalCase the AttributeValue members (S, N, Bool,
    // Null, Ss, Ns, Bs). The all-caps SDK names are rejected at deploy time with
    // SCHEMA_VALIDATION_FAILED, which synth cannot catch.
    for (const [name, state] of Object.entries(def.States)) {
      if (!String(state.Resource ?? '').includes('aws-sdk:dynamodb:')) continue;
      const args = JSON.stringify(state.Arguments ?? {});
      expect(args, name).not.toMatch(/"(BOOL|NULL|SS|NS|BS)":/);
    }
  });

  it('retries ConfirmBooking at least 5 times before parking it for a manual fix', () => {
    const retry = def.States.ConfirmBooking!.Retry ?? [];
    expect(retry[0]?.MaxAttempts).toBeGreaterThanOrEqual(5);
    expect(def.States.ConfirmBooking!.Catch?.[0]?.Next).toBe('RecordConfirmFailure');
    expect(def.States.ConfirmFailedNeedsManualFix!.Type).toBe('Fail');
  });
});

describe('BookingSaga paths (simulated with the real definition)', () => {
  it('happy path: reserve -> pay -> mark paid -> confirm (with tickets) -> publish', async () => {
    const res = await simulate(def, request, happyMocks());
    expect(res.status).toBe('SUCCEEDED');
    expect(res.path).toEqual([
      'NormalizeInput',
      'ReserveTickets',
      'ProcessPayment',
      'MarkPaid',
      'ConfirmBooking',
      'PublishConfirmed',
      'BookingConfirmed',
    ]);

    // Reserve: one atomic transaction over the event counters and the booking status.
    const reserve = res.calls.ReserveTickets![0] as TransactArgs;
    const [eventUpdate, bookingUpdate] = reserve.TransactItems.map((i) => i.Update!) as Record<
      string,
      unknown
    >[];
    expect(eventUpdate).toMatchObject({
      ConditionExpression: 'available >= :q',
      ExpressionAttributeValues: { ':q': { N: '3' } },
    });
    expect(bookingUpdate).toMatchObject({ ConditionExpression: '#s = :pending' });
    const holdExpiry = (bookingUpdate!.ExpressionAttributeValues as Record<string, { S: string }>)[
      ':exp'
    ]!.S;
    const minutesAhead = (Date.parse(holdExpiry) - Date.now()) / 60_000;
    expect(minutesAhead).toBeGreaterThan(9.9);
    expect(minutesAhead).toBeLessThan(10.1);

    // Payment amount = quantity * 2500 cents.
    expect((res.calls.ProcessPayment![0] as { Payload: unknown }).Payload).toMatchObject({
      action: 'charge',
      bookingId: request.bookingId,
      amount: 7500,
    });

    // Confirm: event + booking + one Put per ticket in ONE transaction.
    const confirm = res.calls.ConfirmBooking![0] as TransactArgs;
    expect(confirm.TransactItems).toHaveLength(2 + request.quantity);
    const puts = confirm.TransactItems.slice(2).map((i) => i.Put!) as {
      Item: Record<string, { S?: string; N?: string }>;
    }[];
    expect(puts.map((p) => p.Item.ticketId!.S)).toEqual([
      `${request.bookingId}#1`,
      `${request.bookingId}#2`,
      `${request.bookingId}#3`,
    ]);
    expect(puts.map((p) => p.Item.ticketNumber!.N)).toEqual(['1', '2', '3']);
    const ids = (
      confirm.TransactItems[1]!.Update!.ExpressionAttributeValues as Record<
        string,
        { L: unknown[] }
      >
    )[':ids']!;
    expect(ids.L).toHaveLength(3);

    const published = res.calls.PublishConfirmed![0] as PutEventsArgs;
    expect(published.Entries[0]!.DetailType).toBe('BookingConfirmed');
    expect(published.Entries[0]!.Detail.ticketIds).toHaveLength(3);
  });

  it('quantity 1 still produces arrays (JSONata singleton pitfall)', async () => {
    const res = await simulate(def, { ...request, quantity: 1 }, happyMocks());
    const confirm = res.calls.ConfirmBooking![0] as TransactArgs;
    expect(confirm.TransactItems).toHaveLength(3);
    const published = res.calls.PublishConfirmed![0] as PutEventsArgs;
    expect(published.Entries[0]!.Detail.ticketIds).toEqual([`${request.bookingId}#1`]);
  });

  it('accepts the EventBridge Pipes shapes: array of records with a JSON string body', async () => {
    const pipeInput = [{ messageId: 'm1', body: JSON.stringify(request) }];
    const res = await simulate(def, pipeInput, happyMocks());
    expect(res.status).toBe('SUCCEEDED');
    expect(res.vars.req).toEqual(request);
  });

  it('sold out: inspector rejects, no payment is attempted', async () => {
    const res = await simulate(
      def,
      request,
      happyMocks({
        ReserveTickets: fail('DynamoDb.TransactionCanceledException'),
        InspectReserveFailure: lambda({ outcome: 'SOLD_OUT', reason: 'SOLD_OUT' }),
      }),
    );
    expect(res.status).toBe('SUCCEEDED');
    expect(res.path).toEqual([
      'NormalizeInput',
      'ReserveTickets',
      'InspectReserveFailure',
      'ReserveOutcome',
      'PublishFailed',
      'BookingFailedHandled',
    ]);
    expect(res.calls.ProcessPayment).toBeUndefined();
    expect((res.calls.PublishFailed![0] as PutEventsArgs).Entries[0]!.Detail.reason).toBe(
      'SOLD_OUT',
    );
  });

  it('transaction conflict: backs off and retries the reservation, then succeeds', async () => {
    let reserveCalls = 0;
    const res = await simulate(
      def,
      request,
      happyMocks({
        ReserveTickets: () => {
          reserveCalls++;
          if (reserveCalls < 3) throw new TaskFailure('DynamoDb.TransactionCanceledException');
          return {};
        },
        InspectReserveFailure: lambda({ outcome: 'RETRY', reason: 'TRANSACTION_CONFLICT' }),
      }),
    );
    expect(res.status).toBe('SUCCEEDED');
    expect(reserveCalls).toBe(3);
    expect(res.path.filter((s) => s === 'BackoffBeforeRetry')).toHaveLength(2);
    // The inspector is told which attempt failed.
    expect(
      (res.calls.InspectReserveFailure as { Payload: { attempt: number } }[]).map(
        (c) => c.Payload.attempt,
      ),
    ).toEqual([0, 1]);
    for (const w of res.waits) {
      expect(Number.isInteger(w)).toBe(true);
      expect(w).toBeGreaterThanOrEqual(1);
      expect(w).toBeLessThanOrEqual(8);
    }
    expect(res.path.at(-1)).toBe('BookingConfirmed');
  });

  it('duplicate execution: inspector says NOOP and nothing else happens', async () => {
    const res = await simulate(
      def,
      request,
      happyMocks({
        ReserveTickets: fail('DynamoDb.TransactionCanceledException'),
        InspectReserveFailure: lambda({ outcome: 'NOOP', reason: 'ALREADY_CONFIRMED' }),
      }),
    );
    expect(res.status).toBe('SUCCEEDED');
    expect(res.path.at(-1)).toBe('AlreadyHandled');
    expect(res.calls.PublishFailed).toBeUndefined();
  });

  it('payment declined: never retried, payment voided, tickets released, failure published', async () => {
    const res = await simulate(
      def,
      request,
      happyMocks({ ProcessPayment: fail('PaymentDeclined') }),
    );
    expect(res.status).toBe('SUCCEEDED');
    expect(res.calls.ProcessPayment).toHaveLength(1);
    expect(res.path).toEqual([
      'NormalizeInput',
      'ReserveTickets',
      'ProcessPayment',
      'VoidPayment',
      'ReleaseTickets',
      'PublishFailed',
      'BookingFailedHandled',
    ]);
    const release = res.calls.ReleaseTickets![0] as TransactArgs;
    const [ev, booking] = release.TransactItems.map((i) => i.Update!) as Record<string, unknown>[];
    expect(ev).toMatchObject({ ConditionExpression: 'heldCount >= :q' });
    expect(String(ev!.UpdateExpression)).toContain('soldOut = :false');
    expect(booking).toMatchObject({
      ConditionExpression: '#s = :held',
      ExpressionAttributeValues: expect.objectContaining({ ':r': { S: 'PAYMENT_DECLINED' } }),
    });
    expect((res.calls.VoidPayment![0] as { Payload: unknown }).Payload).toEqual({
      action: 'refund',
      bookingId: request.bookingId,
    });
    expect((res.calls.PublishFailed![0] as PutEventsArgs).Entries[0]!.Detail.reason).toBe(
      'PAYMENT_DECLINED',
    );
  });

  it('payment timeout: retried twice, then succeeds', async () => {
    const res = await simulate(
      def,
      request,
      happyMocks({
        ProcessPayment: (_args, attempt) => {
          if (attempt < 2) throw new TaskFailure('PaymentProviderTimeout');
          return { Payload: { paymentId: 'pay_late' } };
        },
      }),
    );
    expect(res.status).toBe('SUCCEEDED');
    expect(res.calls.ProcessPayment).toHaveLength(3);
    expect(res.vars.paymentId).toBe('pay_late');
  });

  it('payment timeout: retries exhausted -> compensation with PAYMENT_TIMEOUT', async () => {
    const res = await simulate(
      def,
      request,
      happyMocks({ ProcessPayment: fail('PaymentProviderTimeout') }),
    );
    expect(res.calls.ProcessPayment).toHaveLength(3);
    expect(res.vars.failureReason).toBe('PAYMENT_TIMEOUT');
    expect(res.path).toContain('ReleaseTickets');
  });

  it('paid but hold already expired by the sweeper: refund and mark FAILED_PAYMENT', async () => {
    const res = await simulate(
      def,
      request,
      happyMocks({ MarkPaid: fail('DynamoDb.ConditionalCheckFailedException') }),
    );
    expect(res.status).toBe('SUCCEEDED');
    expect(res.calls.MarkPaid).toHaveLength(1); // a condition failure is not retried
    expect(res.path).toEqual([
      'NormalizeInput',
      'ReserveTickets',
      'ProcessPayment',
      'MarkPaid',
      'RefundExpiredHold',
      'MarkRefunded',
      'PublishFailed',
      'BookingFailedHandled',
    ]);
    expect(res.calls.ReleaseTickets).toBeUndefined(); // the sweeper already released them
    const marked = res.calls.MarkRefunded![0] as Record<string, unknown>;
    expect(marked).toMatchObject({
      ConditionExpression: '#s = :expired',
      ExpressionAttributeValues: expect.objectContaining({
        ':r': { S: 'HOLD_EXPIRED_REFUNDED' },
        ':pid': { S: 'pay_123' },
      }),
    });
    expect((res.calls.PublishFailed![0] as PutEventsArgs).Entries[0]!.Detail.reason).toBe(
      'HOLD_EXPIRED_REFUNDED',
    );
  });

  it('confirm keeps failing: retried, recorded in saga-failures, execution fails (alarm)', async () => {
    const res = await simulate(
      def,
      request,
      happyMocks({ ConfirmBooking: fail('DynamoDb.InternalServerErrorException') }),
    );
    expect(res.status).toBe('FAILED');
    expect(res.error).toBe('ConfirmFailed');
    expect(res.calls.ConfirmBooking!.length).toBeGreaterThanOrEqual(6);
    expect(res.path.slice(-2)).toEqual(['RecordConfirmFailure', 'ConfirmFailedNeedsManualFix']);
    const msg = (res.calls.RecordConfirmFailure![0] as { MessageBody: Record<string, unknown> })
      .MessageBody;
    expect(msg).toMatchObject({ stage: 'CONFIRM', bookingId: request.bookingId });
  });

  it('release finds the booking no longer HELD: treated as done, failure still published', async () => {
    const res = await simulate(
      def,
      request,
      happyMocks({
        ProcessPayment: fail('PaymentDeclined'),
        ReleaseTickets: fail('DynamoDb.TransactionCanceledException'),
      }),
    );
    expect(res.status).toBe('SUCCEEDED');
    expect(res.path).toContain('ReleaseAlreadyDoneOrDeferred');
    expect(res.path.at(-1)).toBe('BookingFailedHandled');
  });

  it('void payment cannot complete: recorded for a manual fix', async () => {
    const res = await simulate(
      def,
      request,
      happyMocks({ ProcessPayment: fail('PaymentDeclined'), VoidPayment: fail('Lambda.Unknown') }),
    );
    expect(res.status).toBe('FAILED');
    expect(res.error).toBe('CompensationFailed');
    expect(res.calls.ReleaseTickets).toBeUndefined();
  });

  it('inspector gives up after contention: final status published, no payment', async () => {
    const res = await simulate(
      def,
      request,
      happyMocks({
        ReserveTickets: fail('DynamoDb.TransactionCanceledException'),
        InspectReserveFailure: lambda({ outcome: 'GAVE_UP', reason: 'RESERVE_CONTENTION' }),
      }),
    );
    expect(res.status).toBe('SUCCEEDED');
    expect((res.calls.PublishFailed![0] as PutEventsArgs).Entries[0]!.Detail.reason).toBe(
      'RESERVE_CONTENTION',
    );
  });
});
