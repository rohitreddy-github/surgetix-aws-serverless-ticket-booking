import { describe, expect, it } from 'vitest';
import {
  deriveBookingId,
  type BookingItem,
  type BookingStatus,
  type EventItem,
  type PaymentItem,
  type TicketItem,
} from '@surgetix/shared';
import {
  evaluateInvariants,
  renderMarkdown,
  type InvariantInput,
} from '../../scripts/lib/invariants';

const T0 = '2026-12-20T10:00:00.000Z';
const T1 = '2026-12-20T10:01:00.000Z';

function booking(
  n: number,
  status: BookingStatus,
  quantity: number,
  userId = `u${n}`,
): BookingItem {
  const idempotencyKey = `key-${n}-abcdef`;
  const bookingId = deriveBookingId(userId, idempotencyKey);
  return {
    bookingId,
    userId,
    eventId: 'E1',
    quantity,
    status,
    idempotencyKey,
    createdAt: T0,
    updatedAt: T1,
    ...(status === 'CONFIRMED'
      ? { ticketIds: Array.from({ length: quantity }, (_, i) => `${bookingId}#${i + 1}`) }
      : {}),
  };
}

const ticketsOf = (b: BookingItem): TicketItem[] =>
  (b.ticketIds ?? []).map((ticketId, i) => ({
    ticketId,
    bookingId: b.bookingId,
    eventId: 'E1',
    userId: b.userId,
    ticketNumber: i + 1,
    issuedAt: T1,
  }));

const paymentOf = (b: BookingItem, refunded = false): PaymentItem => ({
  bookingId: b.bookingId,
  paymentId: `pay_${b.bookingId}`,
  eventId: 'E1',
  userId: b.userId,
  amountCents: b.quantity * 2500,
  createdAt: T0,
  refunded,
});

/** A consistent, settled scenario: capacity 5, two confirmed bookings (2 + 3), assorted failures. */
function healthy(): InvariantInput {
  const c1 = booking(1, 'CONFIRMED', 2);
  const c2 = booking(2, 'CONFIRMED', 3);
  const declined = booking(3, 'FAILED_PAYMENT', 1);
  const refundedLate = booking(4, 'FAILED_PAYMENT', 1);
  const soldOut = booking(5, 'REJECTED_SOLD_OUT', 4);
  const expired = booking(6, 'EXPIRED', 2);
  const event: EventItem = {
    eventId: 'E1',
    name: 'n',
    venue: 'v',
    startsAt: T0,
    saleOpensAt: T0,
    capacity: 5,
    soldCount: 5,
    heldCount: 0,
    available: 0,
    maxPerBooking: 4,
    soldOut: true,
    version: 1,
    createdAt: T0,
  };
  return {
    event,
    bookings: [c1, c2, declined, refundedLate, soldOut, expired],
    tickets: [...ticketsOf(c1), ...ticketsOf(c2)],
    payments: [paymentOf(c1), paymentOf(c2), paymentOf(refundedLate, true)],
    dlqCounts: { 'booking-requests-dlq': 0, 'saga-failures': 0, 'event-consumers-dlq': 0 },
  };
}

const check = (input: InvariantInput, id: string) =>
  evaluateInvariants(input).checks.find((c) => c.id === id)!;

describe('evaluateInvariants', () => {
  it('passes a consistent, settled event', () => {
    const report = evaluateInvariants(healthy());
    expect(report.checks.filter((c) => !c.pass)).toEqual([]);
    expect(report.pass).toBe(true);
    expect(report.stats).toMatchObject({
      confirmed: 2,
      failedPayment: 2,
      rejectedSoldOut: 1,
      expired: 1,
      ticketsSold: 5,
      paymentsRefunded: 1,
    });
  });

  it('I1 fails on oversell or an inconsistent available counter', () => {
    const over = healthy();
    over.event = { ...over.event, soldCount: 6, available: -1 };
    expect(check(over, 'I1').pass).toBe(false);
    const drift = healthy();
    drift.event = { ...drift.event, available: 1 };
    expect(check(drift, 'I1').pass).toBe(false);
  });

  it('I2 fails when money is taken without a ticket (lost money)', () => {
    const input = healthy();
    const declined = input.bookings[2]!;
    input.payments.push(paymentOf(declined)); // charged, not refunded, booking FAILED_PAYMENT
    const c = check(input, 'I2');
    expect(c.pass).toBe(false);
    expect(c.details).toContain('charged but not confirmed');
  });

  it('I2 fails when a confirmed booking has no payment or the wrong number of tickets', () => {
    const noPay = healthy();
    noPay.payments = noPay.payments.slice(1);
    expect(check(noPay, 'I2').details).toContain('confirmed without payment');
    const missingTicket = healthy();
    missingTicket.tickets = missingTicket.tickets.slice(1);
    expect(check(missingTicket, 'I2').details).toContain('wrong ticket count');
  });

  it('I3 fails while bookings are still in flight or took longer than 15 minutes', () => {
    const inFlight = healthy();
    inFlight.bookings.push(booking(7, 'HELD', 1));
    expect(check(inFlight, 'I3').pass).toBe(false);
    const slow = healthy();
    slow.bookings[5] = { ...slow.bookings[5]!, updatedAt: '2026-12-20T10:20:00.000Z' };
    expect(check(slow, 'I3').pass).toBe(false);
  });

  it('I4 fails on duplicate bookings for one key or duplicate-request mismatches', () => {
    const dup = healthy();
    dup.bookings.push({ ...dup.bookings[0]!, bookingId: 'different-id' });
    expect(check(dup, 'I4').pass).toBe(false);
    const mismatch = healthy();
    mismatch.loadTest = {
      totalRequests: 10,
      status202: 5,
      status200: 1,
      status409: 4,
      status4xxOther: 0,
      status5xx: 0,
      duplicatesSent: 2,
      duplicatesDeduplicated: 1,
      duplicateMismatches: 1,
      latencyMs: { p50: 50, p95: 120, p99: 200 },
      targetPeakRps: 20,
      avgRps: 16.7,
      durationSeconds: 30,
    };
    expect(check(mismatch, 'I4').pass).toBe(false);
  });

  it('I5 fails when sold tickets and confirmed quantities diverge, or holds remain', () => {
    const drift = healthy();
    drift.event = { ...drift.event, soldCount: 4, available: 1 };
    expect(check(drift, 'I5').pass).toBe(false);
    const held = healthy();
    held.event = { ...held.event, soldCount: 4, heldCount: 1 };
    expect(check(held, 'I5').pass).toBe(false);
  });

  it('fails when any DLQ has messages', () => {
    const input = healthy();
    input.dlqCounts['saga-failures'] = 1;
    expect(check(input, 'DLQ').pass).toBe(false);
    expect(evaluateInvariants(input).pass).toBe(false);
  });

  it('renders a markdown report with a PASS/FAIL table', () => {
    const md = renderMarkdown(evaluateInvariants(healthy()), T1);
    expect(md).toContain('Overall: **PASS**');
    expect(md).toContain('| I1 | No oversell | PASS |');
    expect(md).toContain('| ticketsSold | 5 |');
  });
});
