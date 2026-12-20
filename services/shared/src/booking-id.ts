import { createHash } from 'node:crypto';

export const BOOKING_ID_LENGTH = 26;

/**
 * bookingId = first 26 hex chars of sha256(userId + ":" + idempotencyKey).
 *
 * Deriving the id from the client's Idempotency-Key means a retried request maps to the
 * SAME booking, so the conditional PutItem (attribute_not_exists) detects the retry (I4).
 * Including userId means two users can never collide by choosing the same key.
 */
export function deriveBookingId(userId: string, idempotencyKey: string): string {
  return createHash('sha256')
    .update(`${userId}:${idempotencyKey}`)
    .digest('hex')
    .slice(0, BOOKING_ID_LENGTH);
}
