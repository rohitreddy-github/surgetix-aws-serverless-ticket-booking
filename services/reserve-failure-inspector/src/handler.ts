/**
 * reserveFailureInspector: called by the saga when ReserveTickets is cancelled.
 * Decides NOOP / RETRY / SOLD_OUT / INVALID / GAVE_UP and writes the final booking status.
 */
import { GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import type { Context } from 'aws-lambda';
import {
  BookingStatus,
  ddb,
  isConditionalCheckFailed,
  logger,
  requireEnv,
  startInvocation,
  type BookingItem,
  type EventItem,
} from '@surgetix/shared';
import { decideReserveFailure, type InspectorOutcome } from './decide';

export interface InspectorInput {
  bookingId: string;
  eventId: string;
  quantity: number;
  attempt: number;
  maxAttempts: number;
}

export interface InspectorResult {
  outcome: InspectorOutcome;
  reason: string;
}

async function get<T>(table: string, key: Record<string, string>): Promise<T | undefined> {
  const res = await ddb().send(
    new GetCommand({ TableName: table, Key: key, ConsistentRead: true }),
  );
  return res.Item as T | undefined;
}

/** PENDING -> final status. Returns false if someone else already moved the booking. */
async function finalizeBooking(
  bookingId: string,
  status: BookingStatus,
  reason: string,
): Promise<boolean> {
  try {
    await ddb().send(
      new UpdateCommand({
        TableName: requireEnv('BOOKINGS_TABLE'),
        Key: { bookingId },
        UpdateExpression:
          'SET #s = :final, failureReason = :r, updatedAt = :now REMOVE holdExpiresAt',
        ConditionExpression: '#s = :pending',
        ExpressionAttributeNames: { '#s': 'status' },
        ExpressionAttributeValues: {
          ':final': status,
          ':r': reason,
          ':now': new Date().toISOString(),
          ':pending': BookingStatus.PENDING,
        },
      }),
    );
    return true;
  } catch (err) {
    if (isConditionalCheckFailed(err)) return false;
    throw err;
  }
}

/**
 * Raise the fast-reject flag, but only if the event really is full. The condition is
 * evaluated atomically, so a concurrent release (which sets soldOut = false and
 * increases `available`) can never leave a stale `true` behind.
 */
async function markSoldOutIfFull(eventId: string): Promise<void> {
  try {
    await ddb().send(
      new UpdateCommand({
        TableName: requireEnv('EVENTS_TABLE'),
        Key: { eventId },
        UpdateExpression: 'SET soldOut = :t',
        ConditionExpression: 'available <= :zero AND soldOut = :f',
        ExpressionAttributeValues: { ':t': true, ':f': false, ':zero': 0 },
      }),
    );
    logger.info('Event marked sold out');
  } catch (err) {
    if (!isConditionalCheckFailed(err)) throw err;
  }
}

export async function handler(input: InspectorInput, context?: Context): Promise<InspectorResult> {
  startInvocation(context);
  logger.appendKeys({ bookingId: input.bookingId, eventId: input.eventId });

  const [booking, event] = await Promise.all([
    get<BookingItem>(requireEnv('BOOKINGS_TABLE'), { bookingId: input.bookingId }),
    get<EventItem>(requireEnv('EVENTS_TABLE'), { eventId: input.eventId }),
  ]);
  const decision = decideReserveFailure(
    booking,
    event,
    input.quantity,
    input.attempt,
    input.maxAttempts,
  );
  logger.info('Reserve failure inspected', { ...decision, attempt: input.attempt });

  if (decision.finalStatus) {
    const moved = await finalizeBooking(input.bookingId, decision.finalStatus, decision.reason);
    if (!moved) return { outcome: 'NOOP', reason: 'MOVED_CONCURRENTLY' };
    if (decision.outcome === 'SOLD_OUT') await markSoldOutIfFull(input.eventId);
  }
  return { outcome: decision.outcome, reason: decision.reason };
}
