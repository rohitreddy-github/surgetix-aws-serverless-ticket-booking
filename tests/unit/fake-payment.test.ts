import { mockClient } from 'aws-sdk-client-mock';
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  PaymentDeclined,
  PaymentProviderTimeout,
  decideOutcome,
  randomLatencyMs,
  seededRng,
} from '../../services/fake-payment/src/payment-logic';
import { createHandler } from '../../services/fake-payment/src/handler';

const rates = { failureRate: 0.1, timeoutRate: 0.02 };

describe('fakePayment outcome probabilities (seeded)', () => {
  it('matches the configured rates over many draws', () => {
    const rng = seededRng(42);
    const counts = { SUCCESS: 0, DECLINE: 0, TIMEOUT: 0, SLOW_SUCCESS: 0 };
    const n = 100_000;
    for (let i = 0; i < n; i++) counts[decideOutcome('user', rates, rng, false)]++;
    expect(counts.DECLINE / n).toBeCloseTo(0.1, 2);
    expect(counts.TIMEOUT / n).toBeCloseTo(0.02, 2);
    expect(counts.SUCCESS / n).toBeCloseTo(0.88, 2);
  });
  it('is deterministic for a given seed', () => {
    const a = seededRng(7);
    const b = seededRng(7);
    for (let i = 0; i < 100; i++) expect(a()).toBe(b());
  });
  it('honours deterministic test overrides only when enabled', () => {
    const always = () => 0.99; // would be SUCCESS
    expect(decideOutcome('test-decline-x', rates, always, true)).toBe('DECLINE');
    expect(decideOutcome('test-timeout-x', rates, always, true)).toBe('TIMEOUT');
    expect(decideOutcome('test-slow-x', rates, always, true)).toBe('SLOW_SUCCESS');
    expect(decideOutcome('test-decline-x', rates, always, false)).toBe('SUCCESS');
    const never = () => 0; // would be TIMEOUT
    expect(decideOutcome('test-success-x', rates, never, true)).toBe('SUCCESS');
    expect(decideOutcome('test-success-x', rates, never, false)).toBe('TIMEOUT');
  });
  it('picks latency within bounds', () => {
    const rng = seededRng(1);
    for (let i = 0; i < 1000; i++) {
      const ms = randomLatencyMs(100, 800, rng);
      expect(ms).toBeGreaterThanOrEqual(100);
      expect(ms).toBeLessThanOrEqual(800);
    }
    expect(() => randomLatencyMs(10, 5, rng)).toThrow();
  });
  it('error names are what Step Functions matches on', () => {
    expect(new PaymentDeclined().name).toBe('PaymentDeclined');
    expect(new PaymentProviderTimeout().name).toBe('PaymentProviderTimeout');
  });
});

describe('fakePayment handler', () => {
  const ddb = mockClient(DynamoDBDocumentClient);
  const deps = (r: number) => ({
    rng: () => r,
    sleep: async () => undefined,
    now: () => new Date('2026-12-20T00:00:00Z'),
  });
  const charge = {
    action: 'charge' as const,
    bookingId: 'B1',
    eventId: 'E1',
    userId: 'alice',
    amount: 5000,
  };

  beforeEach(() => {
    ddb.reset();
    process.env.PAYMENTS_TABLE = 'Payments';
    process.env.FAILURE_RATE = '0.1';
    process.env.TIMEOUT_RATE = '0.02';
    process.env.ALLOW_TEST_OVERRIDES = 'true';
  });

  it('charges once and records the payment with a conditional put', async () => {
    ddb.on(GetCommand).resolves({});
    ddb.on(PutCommand).resolves({});
    const res = await createHandler(deps(0.5))(charge);
    expect(res).toMatchObject({ amount: 5000 });
    expect((res as { paymentId: string }).paymentId).toMatch(/^pay_[0-9A-Z]{26}$/);
    const put = ddb.commandCalls(PutCommand)[0]!.args[0].input;
    expect(put.ConditionExpression).toBe('attribute_not_exists(bookingId)');
  });

  it('is idempotent: a second charge returns the SAME paymentId without charging', async () => {
    ddb.on(GetCommand).resolves({
      Item: { bookingId: 'B1', paymentId: 'pay_FIRST', amountCents: 5000, refunded: false },
    });
    const res = await createHandler(deps(0.01 /* would time out */))(charge);
    expect(res).toEqual({ paymentId: 'pay_FIRST', amount: 5000 });
    expect(ddb.commandCalls(PutCommand)).toHaveLength(0);
  });

  it('returns the winner when a concurrent charge raced it', async () => {
    ddb
      .on(GetCommand)
      .resolvesOnce({})
      .resolves({
        Item: { bookingId: 'B1', paymentId: 'pay_WINNER', amountCents: 5000, refunded: false },
      });
    ddb
      .on(PutCommand)
      .rejects(new ConditionalCheckFailedException({ message: 'exists', $metadata: {} }));
    const res = await createHandler(deps(0.5))(charge);
    expect(res).toEqual({ paymentId: 'pay_WINNER', amount: 5000 });
  });

  it('throws PaymentDeclined / PaymentProviderTimeout without recording anything', async () => {
    ddb.on(GetCommand).resolves({});
    await expect(createHandler(deps(0.05))(charge)).rejects.toBeInstanceOf(PaymentDeclined);
    await expect(createHandler(deps(0.01))(charge)).rejects.toBeInstanceOf(PaymentProviderTimeout);
    await expect(createHandler(deps(0.5))({ ...charge, userId: 'test-decline-1' })).rejects.toThrow(
      'declined',
    );
    expect(ddb.commandCalls(PutCommand)).toHaveLength(0);
  });

  it('refund marks refunded=true; refunding nothing is a no-op', async () => {
    ddb.on(UpdateCommand).resolvesOnce({ Attributes: { paymentId: 'pay_1' } });
    expect(await createHandler(deps(0.5))({ action: 'refund', bookingId: 'B1' })).toEqual({
      refunded: true,
      paymentId: 'pay_1',
    });
    ddb
      .on(UpdateCommand)
      .rejects(new ConditionalCheckFailedException({ message: 'none', $metadata: {} }));
    expect(await createHandler(deps(0.5))({ action: 'refund', bookingId: 'B2' })).toEqual({
      refunded: false,
    });
  });
});
