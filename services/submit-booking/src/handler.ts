/**
 * POST /events/{eventId}/bookings
 *
 * Records the user's INTENT to book and enqueues it. It never touches inventory: the
 * Step Functions saga does that. This keeps the API fast and lets SQS absorb the burst.
 */
import { DeleteCommand, GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import {
  BookingStatus,
  ErrorCode,
  HttpError,
  IdParamSchema,
  IdempotencyKeySchema,
  SubmitBookingBodySchema,
  badRequest,
  conflict,
  ddb,
  deriveBookingId,
  getCaller,
  getHeader,
  isConditionalCheckFailed,
  json,
  logger,
  notFound,
  parseJsonBody,
  requireEnv,
  tracer,
  withApiErrors,
  type BookingItem,
  type BookingRequestMessage,
  type EventItem,
} from '@surgetix/shared';

export const EVENT_CACHE_TTL_MS = 5_000;

const sqs = tracer.captureAWSv3Client(new SQSClient({}));
const eventCache = new Map<string, { event: EventItem | undefined; expiresAt: number }>();

/** Test hook: clear the in-memory event cache. */
export function clearEventCache(): void {
  eventCache.clear();
}

/** GetItem on the event, cached for 5 s per Lambda container to save reads during a rush. */
async function getEventCached(eventId: string): Promise<EventItem | undefined> {
  const cached = eventCache.get(eventId);
  if (cached && cached.expiresAt > Date.now()) return cached.event;
  const res = await ddb().send(
    new GetCommand({ TableName: requireEnv('EVENTS_TABLE'), Key: { eventId } }),
  );
  const event = res.Item as EventItem | undefined;
  eventCache.set(eventId, { event, expiresAt: Date.now() + EVENT_CACHE_TTL_MS });
  return event;
}

async function getBooking(bookingId: string): Promise<BookingItem | undefined> {
  const res = await ddb().send(
    new GetCommand({
      TableName: requireEnv('BOOKINGS_TABLE'),
      Key: { bookingId },
      ConsistentRead: true,
    }),
  );
  return res.Item as BookingItem | undefined;
}

function acceptedBody(bookingId: string, status: string): Record<string, string> {
  return { bookingId, status, statusUrl: `/bookings/${bookingId}` };
}

/** A retry with the same Idempotency-Key must describe the same booking. */
function assertSameRequest(existing: BookingItem, eventId: string, quantity: number): void {
  if (existing.eventId !== eventId || existing.quantity !== quantity) {
    throw new HttpError(
      422,
      ErrorCode.IDEMPOTENCY_KEY_REUSED,
      'This Idempotency-Key was already used for a different booking request',
    );
  }
}

export const handler = withApiErrors(async (event) => {
  // 1. Validate input. userId comes from the verified JWT, never from the body.
  const caller = getCaller(event);
  const eventId = IdParamSchema.parse(event.pathParameters?.eventId);
  const rawKey = getHeader(event, 'Idempotency-Key');
  if (!rawKey) {
    throw badRequest(ErrorCode.MISSING_IDEMPOTENCY_KEY, 'Idempotency-Key header is required');
  }
  const idempotencyKey = IdempotencyKeySchema.parse(rawKey);
  const { quantity } = SubmitBookingBodySchema.parse(parseJsonBody(event));

  const bookingId = deriveBookingId(caller.userId, idempotencyKey);
  logger.appendKeys({ bookingId, eventId });

  // 2. Fast checks against the (cached) event.
  const ev = await getEventCached(eventId);
  if (!ev) throw notFound(ErrorCode.EVENT_NOT_FOUND, `Event ${eventId} not found`);
  if (quantity > ev.maxPerBooking) {
    throw badRequest(
      ErrorCode.INVALID_QUANTITY,
      `quantity must be between 1 and ${ev.maxPerBooking} for this event`,
    );
  }
  const saleOpen = Date.now() >= Date.parse(ev.saleOpensAt);
  if (!saleOpen || ev.soldOut) {
    // A client retrying an ALREADY ACCEPTED booking should still get its booking back.
    const existing = await getBooking(bookingId);
    if (existing) {
      assertSameRequest(existing, eventId, quantity);
      return json(200, acceptedBody(bookingId, existing.status));
    }
    if (!saleOpen)
      throw conflict(ErrorCode.SALE_NOT_OPEN, 'The sale for this event is not open yet');
    // Fast path: once sold out, reject immediately instead of starting thousands of workflows.
    throw conflict(ErrorCode.SOLD_OUT, 'This event is sold out');
  }

  // 3. Record the intent. The conditional put makes retries idempotent (I4).
  const now = new Date();
  const holdMinutes = Number(process.env.HOLD_MINUTES ?? '10');
  const booking: BookingItem = {
    bookingId,
    userId: caller.userId,
    eventId,
    quantity,
    status: BookingStatus.PENDING,
    idempotencyKey,
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
    // Processing deadline for PENDING; the saga overwrites it with the hold expiry (see types.ts).
    holdExpiresAt: new Date(now.getTime() + holdMinutes * 60_000).toISOString(),
  };
  try {
    await ddb().send(
      new PutCommand({
        TableName: requireEnv('BOOKINGS_TABLE'),
        Item: booking,
        ConditionExpression: 'attribute_not_exists(bookingId)',
      }),
    );
  } catch (err) {
    if (!isConditionalCheckFailed(err)) throw err;
    const existing = await getBooking(bookingId);
    if (!existing) throw err; // cannot happen: the condition failed because it exists
    assertSameRequest(existing, eventId, quantity);
    logger.info('Duplicate booking request (idempotent replay)', { status: existing.status });
    return json(200, acceptedBody(bookingId, existing.status));
  }

  // 4. Enqueue for the saga.
  const message: BookingRequestMessage = { bookingId, eventId, userId: caller.userId, quantity };
  try {
    await sqs.send(
      new SendMessageCommand({
        QueueUrl: requireEnv('BOOKING_QUEUE_URL'),
        MessageBody: JSON.stringify(message),
      }),
    );
  } catch (err) {
    // Undo the PENDING record so a client retry (same key) starts cleanly.
    logger.error('Failed to enqueue booking; rolling back PENDING record', { error: err as Error });
    await ddb()
      .send(
        new DeleteCommand({
          TableName: requireEnv('BOOKINGS_TABLE'),
          Key: { bookingId },
          ConditionExpression: '#s = :pending',
          ExpressionAttributeNames: { '#s': 'status' },
          ExpressionAttributeValues: { ':pending': BookingStatus.PENDING },
        }),
      )
      .catch((deleteErr: unknown) =>
        logger.error('Rollback failed; sweeper will expire the booking', {
          error: deleteErr as Error,
        }),
      );
    throw new HttpError(
      503,
      ErrorCode.SERVICE_UNAVAILABLE,
      'Could not accept booking, please retry',
    );
  }

  // 5. Accepted: the client polls statusUrl.
  logger.info('Booking accepted', { quantity });
  return json(202, acceptedBody(bookingId, BookingStatus.PENDING));
});
