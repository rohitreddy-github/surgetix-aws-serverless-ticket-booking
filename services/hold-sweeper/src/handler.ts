/**
 * holdSweeper: the safety net for invariant I3 (no stuck holds). Runs every 5 minutes.
 *
 *  - HELD bookings whose hold expired  -> release tickets + EXPIRED (one transaction)
 *  - PENDING bookings past their processing deadline (never reached the saga, e.g. the
 *    message went to the DLQ) -> EXPIRED. PENDING holds no inventory, so nothing to release.
 *
 * Every transition is conditional on the expected status, so a race with the saga is safe:
 * whoever moves the booking first wins and the other side sees a condition failure.
 */
import { QueryCommand, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import type { Context } from 'aws-lambda';
import {
  BookingStatus,
  DetailType,
  ddb,
  isConditionalCheckFailed,
  isTransactionCanceled,
  logger,
  mapWithConcurrency,
  publishEvents,
  requireEnv,
  startInvocation,
  type BookingFailedDetail,
  type BookingItem,
} from '@surgetix/shared';

export const HOLD_EXPIRED = 'HOLD_EXPIRED';
export const NEVER_PROCESSED = 'NEVER_PROCESSED';
const CONCURRENCY = 10;

export interface SweepResult {
  releasedHolds: number;
  expiredPending: number;
  skipped: number;
}

/** All bookings with the given status whose holdExpiresAt is before `nowIso` (GSI byStatusHoldExpiry). */
async function queryExpired(status: BookingStatus, nowIso: string): Promise<BookingItem[]> {
  const items: BookingItem[] = [];
  let startKey: Record<string, unknown> | undefined;
  do {
    const res = await ddb().send(
      new QueryCommand({
        TableName: requireEnv('BOOKINGS_TABLE'),
        IndexName: 'byStatusHoldExpiry',
        KeyConditionExpression: '#s = :s AND holdExpiresAt < :now',
        ExpressionAttributeNames: { '#s': 'status' },
        ExpressionAttributeValues: { ':s': status, ':now': nowIso },
        ExclusiveStartKey: startKey,
      }),
    );
    items.push(...((res.Items ?? []) as BookingItem[]));
    startKey = res.LastEvaluatedKey;
  } while (startKey);
  return items;
}

/** Same transaction as the saga's ReleaseTickets, but the booking ends EXPIRED. */
export async function releaseExpiredHold(b: BookingItem, nowIso: string): Promise<boolean> {
  try {
    await ddb().send(
      new TransactWriteCommand({
        TransactItems: [
          {
            Update: {
              TableName: requireEnv('EVENTS_TABLE'),
              Key: { eventId: b.eventId },
              UpdateExpression:
                'SET heldCount = heldCount - :q, available = available + :q, soldOut = :f',
              ConditionExpression: 'heldCount >= :q',
              ExpressionAttributeValues: { ':q': b.quantity, ':f': false },
            },
          },
          {
            Update: {
              TableName: requireEnv('BOOKINGS_TABLE'),
              Key: { bookingId: b.bookingId },
              UpdateExpression:
                'SET #s = :expired, failureReason = :r, updatedAt = :now REMOVE holdExpiresAt',
              ConditionExpression: '#s = :held',
              ExpressionAttributeNames: { '#s': 'status' },
              ExpressionAttributeValues: {
                ':expired': BookingStatus.EXPIRED,
                ':held': BookingStatus.HELD,
                ':r': HOLD_EXPIRED,
                ':now': nowIso,
              },
            },
          },
        ],
      }),
    );
    return true;
  } catch (err) {
    // The saga moved it first (or a transient conflict): skip; the next sweep re-checks.
    if (isTransactionCanceled(err)) return false;
    throw err;
  }
}

async function expireStalePending(b: BookingItem, nowIso: string): Promise<boolean> {
  try {
    await ddb().send(
      new UpdateCommand({
        TableName: requireEnv('BOOKINGS_TABLE'),
        Key: { bookingId: b.bookingId },
        UpdateExpression:
          'SET #s = :expired, failureReason = :r, updatedAt = :now REMOVE holdExpiresAt',
        ConditionExpression: '#s = :pending',
        ExpressionAttributeNames: { '#s': 'status' },
        ExpressionAttributeValues: {
          ':expired': BookingStatus.EXPIRED,
          ':pending': BookingStatus.PENDING,
          ':r': NEVER_PROCESSED,
          ':now': nowIso,
        },
      }),
    );
    return true;
  } catch (err) {
    if (isConditionalCheckFailed(err)) return false;
    throw err;
  }
}

function failedEvent(
  b: BookingItem,
  reason: string,
): { detailType: DetailType; detail: BookingFailedDetail } {
  return {
    detailType: DetailType.BookingFailed,
    detail: {
      bookingId: b.bookingId,
      eventId: b.eventId,
      userId: b.userId,
      quantity: b.quantity,
      reason,
    },
  };
}

export async function handler(_event?: unknown, context?: Context): Promise<SweepResult> {
  startInvocation(context);
  const nowIso = new Date().toISOString();

  const [held, pending] = await Promise.all([
    queryExpired(BookingStatus.HELD, nowIso),
    queryExpired(BookingStatus.PENDING, nowIso),
  ]);

  const heldResults = await mapWithConcurrency(held, CONCURRENCY, (b) =>
    releaseExpiredHold(b, nowIso),
  );
  const pendingResults = await mapWithConcurrency(pending, CONCURRENCY, (b) =>
    expireStalePending(b, nowIso),
  );

  const released = held.filter((_, i) => heldResults[i]);
  const expired = pending.filter((_, i) => pendingResults[i]);
  const notifications = [
    ...released.map((b) => failedEvent(b, HOLD_EXPIRED)),
    ...expired.map((b) => failedEvent(b, NEVER_PROCESSED)),
  ];
  if (notifications.length > 0) {
    // Best effort: a failed notification must not undo a correct release.
    await publishEvents(requireEnv('EVENT_BUS_NAME'), notifications).catch((err: unknown) =>
      logger.error('Failed to publish BookingFailed events', { error: err as Error }),
    );
  }

  const result: SweepResult = {
    releasedHolds: released.length,
    expiredPending: expired.length,
    skipped: held.length + pending.length - released.length - expired.length,
  };
  logger.info('Sweep finished', { ...result });
  return result;
}
