import { BookingStatus, type BookingItem, type EventItem } from './types';

/** Public shape of a booking (internal fields like idempotencyKey/executionArn omitted). */
export function toPublicBooking(b: BookingItem): Record<string, unknown> {
  return {
    bookingId: b.bookingId,
    eventId: b.eventId,
    quantity: b.quantity,
    status: b.status,
    createdAt: b.createdAt,
    updatedAt: b.updatedAt,
    ...(b.status === BookingStatus.HELD && b.holdExpiresAt
      ? { holdExpiresAt: b.holdExpiresAt }
      : {}),
    ...(b.failureReason ? { failureReason: b.failureReason } : {}),
    ...(b.ticketIds ? { ticketIds: b.ticketIds } : {}),
  };
}

/** Public shape of an event with the computed availability. */
export function toPublicEvent(e: EventItem): Record<string, unknown> {
  return {
    eventId: e.eventId,
    name: e.name,
    venue: e.venue,
    startsAt: e.startsAt,
    saleOpensAt: e.saleOpensAt,
    capacity: e.capacity,
    maxPerBooking: e.maxPerBooking,
    available: Math.max(0, e.capacity - e.soldCount - e.heldCount),
    soldOut: e.soldOut,
  };
}
