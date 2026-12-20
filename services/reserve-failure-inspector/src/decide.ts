import { BookingStatus, type BookingItem, type EventItem } from '@surgetix/shared';

export type InspectorOutcome = 'NOOP' | 'RETRY' | 'SOLD_OUT' | 'INVALID' | 'GAVE_UP';

export interface Decision {
  outcome: InspectorOutcome;
  reason: string;
  /** The final booking status to write (for SOLD_OUT / INVALID / GAVE_UP). */
  finalStatus?: BookingStatus;
}

/**
 * Why did ReserveTickets' TransactWriteItems get cancelled? We decide from the CURRENT
 * state rather than parsing error strings:
 *   - booking no longer PENDING  -> a duplicate/late execution: do nothing (NOOP)
 *   - event missing / bad qty    -> REJECTED_INVALID
 *   - not enough tickets left    -> REJECTED_SOLD_OUT
 *   - otherwise the condition would have passed, so the cancellation was a transient
 *     TransactionConflict on the hot event item: RETRY with backoff, up to maxAttempts.
 */
export function decideReserveFailure(
  booking: BookingItem | undefined,
  event: EventItem | undefined,
  quantity: number,
  attempt: number,
  maxAttempts: number,
): Decision {
  if (!booking) return { outcome: 'NOOP', reason: 'BOOKING_NOT_FOUND' };
  if (booking.status !== BookingStatus.PENDING) {
    return { outcome: 'NOOP', reason: `ALREADY_${booking.status}` };
  }
  if (!event) {
    return {
      outcome: 'INVALID',
      reason: 'EVENT_NOT_FOUND',
      finalStatus: BookingStatus.REJECTED_INVALID,
    };
  }
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > event.maxPerBooking) {
    return {
      outcome: 'INVALID',
      reason: 'INVALID_QUANTITY',
      finalStatus: BookingStatus.REJECTED_INVALID,
    };
  }
  if (event.available < quantity) {
    return {
      outcome: 'SOLD_OUT',
      reason: event.available <= 0 ? 'SOLD_OUT' : 'NOT_ENOUGH_TICKETS',
      finalStatus: BookingStatus.REJECTED_SOLD_OUT,
    };
  }
  if (attempt + 1 >= maxAttempts) {
    // Still PENDING and tickets exist, but we kept losing the race. Give up cleanly:
    // nothing is held for a PENDING booking, so EXPIRED needs no compensation.
    return { outcome: 'GAVE_UP', reason: 'RESERVE_CONTENTION', finalStatus: BookingStatus.EXPIRED };
  }
  return { outcome: 'RETRY', reason: 'TRANSACTION_CONFLICT' };
}
