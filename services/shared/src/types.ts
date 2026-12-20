/** Booking lifecycle. See SURGETIX_SPEC.md §7.2 and docs/architecture.md. */
export const BookingStatus = {
  PENDING: 'PENDING',
  HELD: 'HELD',
  PAID: 'PAID',
  CONFIRMED: 'CONFIRMED',
  FAILED_PAYMENT: 'FAILED_PAYMENT',
  REJECTED_SOLD_OUT: 'REJECTED_SOLD_OUT',
  REJECTED_INVALID: 'REJECTED_INVALID',
  EXPIRED: 'EXPIRED',
} as const;
export type BookingStatus = (typeof BookingStatus)[keyof typeof BookingStatus];

export const FINAL_STATUSES: readonly BookingStatus[] = [
  BookingStatus.CONFIRMED,
  BookingStatus.FAILED_PAYMENT,
  BookingStatus.REJECTED_SOLD_OUT,
  BookingStatus.REJECTED_INVALID,
  BookingStatus.EXPIRED,
];

export const IN_FLIGHT_STATUSES: readonly BookingStatus[] = [
  BookingStatus.PENDING,
  BookingStatus.HELD,
  BookingStatus.PAID,
];

export function isFinalStatus(status: string): boolean {
  return (FINAL_STATUSES as readonly string[]).includes(status);
}

/** Item in the Events table. */
export interface EventItem {
  eventId: string;
  name: string;
  venue: string;
  startsAt: string;
  saleOpensAt: string;
  capacity: number;
  soldCount: number;
  heldCount: number;
  /**
   * available = capacity - soldCount - heldCount, stored explicitly.
   * DynamoDB condition expressions cannot do arithmetic, so the "no oversell" condition
   * is written as `available >= :q` against this counter (ADR-002).
   */
  available: number;
  maxPerBooking: number;
  soldOut: boolean;
  version: number;
  createdAt: string;
}

/** Item in the Bookings table. */
export interface BookingItem {
  bookingId: string;
  userId: string;
  eventId: string;
  quantity: number;
  status: BookingStatus;
  idempotencyKey: string;
  createdAt: string;
  updatedAt: string;
  /**
   * While HELD: when the hold expires. While PENDING: the processing deadline after which
   * the sweeper expires a booking that never reached the saga. Removed on final states so
   * the byStatusHoldExpiry GSI stays sparse (only in-flight bookings).
   */
  holdExpiresAt?: string;
  paymentId?: string;
  failureReason?: string;
  ticketIds?: string[];
  executionArn?: string;
}

/** Item in the Tickets table. */
export interface TicketItem {
  ticketId: string;
  bookingId: string;
  eventId: string;
  userId: string;
  ticketNumber: number;
  issuedAt: string;
  s3Key?: string;
}

/** Item in the Payments table (owned by the fake payment provider). */
export interface PaymentItem {
  bookingId: string;
  paymentId: string;
  eventId: string;
  userId: string;
  amountCents: number;
  createdAt: string;
  refunded: boolean;
  refundedAt?: string;
}

/** Message placed on the booking-requests queue by submitBooking. */
export interface BookingRequestMessage {
  bookingId: string;
  eventId: string;
  userId: string;
  quantity: number;
}
