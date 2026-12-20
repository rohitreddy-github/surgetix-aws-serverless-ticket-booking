/**
 * fakePayment: SIMULATES AN EXTERNAL PAYMENT PROVIDER (like Stripe).
 *
 * No real money moves. It exists so the saga's failure handling (declines, timeouts,
 * refunds) can be tested under load. Behaviour per call (env-configurable):
 *   - random latency in [MIN_LATENCY_MS, MAX_LATENCY_MS]
 *   - TIMEOUT_RATE  -> throws PaymentProviderTimeout (retryable)
 *   - FAILURE_RATE  -> throws PaymentDeclined (never retried)
 *   - otherwise     -> { paymentId: "pay_<ulid>" }
 *
 * Idempotent like a real provider with idempotency keys: the Payments table maps
 * bookingId -> paymentId with a conditional put, so a retried charge returns the SAME
 * paymentId instead of charging twice. Refunds set refunded = true.
 */
import { GetCommand, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import type { Context } from 'aws-lambda';
import { ulid } from 'ulid';
import {
  ddb,
  isConditionalCheckFailed,
  logger,
  requireEnv,
  startInvocation,
  type PaymentItem,
} from '@surgetix/shared';
import {
  PaymentDeclined,
  PaymentProviderTimeout,
  decideOutcome,
  randomLatencyMs,
  type Rng,
} from './payment-logic';

export interface ChargeRequest {
  action?: 'charge';
  bookingId: string;
  eventId: string;
  userId: string;
  amount: number;
}
export interface RefundRequest {
  action: 'refund';
  bookingId: string;
}
export type PaymentRequest = ChargeRequest | RefundRequest;

export interface ChargeResult {
  paymentId: string;
  amount: number;
}
export interface RefundResult {
  refunded: boolean;
  paymentId?: string;
}

export interface Deps {
  rng: Rng;
  sleep: (ms: number) => Promise<void>;
  now: () => Date;
}

const defaultDeps: Deps = {
  rng: Math.random,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: () => new Date(),
};

function numEnv(name: string, fallback: number): number {
  const v = process.env[name];
  return v === undefined || v === '' ? fallback : Number(v);
}

async function getPayment(bookingId: string): Promise<PaymentItem | undefined> {
  const res = await ddb().send(
    new GetCommand({
      TableName: requireEnv('PAYMENTS_TABLE'),
      Key: { bookingId },
      ConsistentRead: true,
    }),
  );
  return res.Item as PaymentItem | undefined;
}

async function charge(req: ChargeRequest, deps: Deps): Promise<ChargeResult> {
  await deps.sleep(
    randomLatencyMs(numEnv('MIN_LATENCY_MS', 100), numEnv('MAX_LATENCY_MS', 800), deps.rng),
  );

  // Idempotency: a booking is charged at most once.
  const existing = await getPayment(req.bookingId);
  if (existing) {
    if (existing.refunded) throw new PaymentDeclined('Payment for this booking was refunded');
    logger.info('Idempotent replay: returning existing payment', { paymentId: existing.paymentId });
    return { paymentId: existing.paymentId, amount: existing.amountCents };
  }

  const outcome = decideOutcome(
    req.userId,
    { failureRate: numEnv('FAILURE_RATE', 0.1), timeoutRate: numEnv('TIMEOUT_RATE', 0.02) },
    deps.rng,
    process.env.ALLOW_TEST_OVERRIDES === 'true',
  );
  logger.info('Payment outcome decided', { outcome });
  if (outcome === 'TIMEOUT') throw new PaymentProviderTimeout();
  if (outcome === 'DECLINE') throw new PaymentDeclined();
  if (outcome === 'SLOW_SUCCESS') await deps.sleep(numEnv('SLOW_TEST_DELAY_MS', 20_000));

  const item: PaymentItem = {
    bookingId: req.bookingId,
    paymentId: `pay_${ulid()}`,
    eventId: req.eventId,
    userId: req.userId,
    amountCents: req.amount,
    createdAt: deps.now().toISOString(),
    refunded: false,
  };
  try {
    await ddb().send(
      new PutCommand({
        TableName: requireEnv('PAYMENTS_TABLE'),
        Item: item,
        ConditionExpression: 'attribute_not_exists(bookingId)',
      }),
    );
  } catch (err) {
    if (!isConditionalCheckFailed(err)) throw err;
    // A concurrent call charged first: return that charge (still exactly one payment).
    const winner = await getPayment(req.bookingId);
    if (!winner) throw err;
    return { paymentId: winner.paymentId, amount: winner.amountCents };
  }
  return { paymentId: item.paymentId, amount: item.amountCents };
}

async function refund(req: RefundRequest, deps: Deps): Promise<RefundResult> {
  try {
    const res = await ddb().send(
      new UpdateCommand({
        TableName: requireEnv('PAYMENTS_TABLE'),
        Key: { bookingId: req.bookingId },
        UpdateExpression: 'SET refunded = :t, refundedAt = if_not_exists(refundedAt, :now)',
        ConditionExpression: 'attribute_exists(bookingId)',
        ExpressionAttributeValues: { ':t': true, ':now': deps.now().toISOString() },
        ReturnValues: 'ALL_NEW',
      }),
    );
    const paymentId = (res.Attributes as PaymentItem | undefined)?.paymentId;
    logger.info('Payment refunded', { paymentId });
    return { refunded: true, ...(paymentId ? { paymentId } : {}) };
  } catch (err) {
    if (!isConditionalCheckFailed(err)) throw err;
    // Nothing was charged for this booking: refunding is a no-op (idempotent "void").
    logger.info('No payment to refund');
    return { refunded: false };
  }
}

export function createHandler(deps: Deps = defaultDeps) {
  return async (event: PaymentRequest, context?: Context): Promise<ChargeResult | RefundResult> => {
    startInvocation(context);
    logger.appendKeys({ bookingId: event.bookingId });
    return event.action === 'refund' ? refund(event, deps) : charge(event, deps);
  };
}

export const handler = createHandler();
