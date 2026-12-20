/**
 * Pure evaluation of the SurgeTix correctness invariants (spec §6). No AWS calls here:
 * check-invariants.ts loads the data, this module judges it (and is unit tested).
 */
import {
  BookingStatus,
  IN_FLIGHT_STATUSES,
  deriveBookingId,
  isFinalStatus,
  type BookingItem,
  type EventItem,
  type PaymentItem,
  type TicketItem,
} from '@surgetix/shared';

export const MAX_SETTLE_MINUTES = 15;

/** Numbers recorded by the k6 run (optional: the checker also works without a load test). */
export interface LoadTestStats {
  totalRequests: number;
  status202: number;
  status200: number;
  status409: number;
  status4xxOther: number;
  status5xx: number;
  duplicatesSent: number;
  duplicatesDeduplicated: number;
  duplicateMismatches: number;
  latencyMs: { p50: number; p95: number; p99: number };
  targetPeakRps: number;
  avgRps: number;
  durationSeconds: number;
}

export interface InvariantInput {
  event: EventItem;
  bookings: BookingItem[];
  tickets: TicketItem[];
  payments: PaymentItem[];
  dlqCounts: Record<string, number>;
  loadTest?: LoadTestStats;
}

export interface CheckResult {
  id: string;
  name: string;
  pass: boolean;
  details: string;
}

export interface InvariantReport {
  eventId: string;
  pass: boolean;
  checks: CheckResult[];
  stats: Record<string, number | string>;
}

const sample = (ids: string[], n = 5): string =>
  ids.length === 0 ? '' : ` e.g. ${ids.slice(0, n).join(', ')}${ids.length > n ? ', ...' : ''}`;

export function evaluateInvariants(input: InvariantInput): InvariantReport {
  const { event, bookings, tickets, payments, dlqCounts } = input;
  const checks: CheckResult[] = [];

  const ticketsByBooking = new Map<string, TicketItem[]>();
  for (const t of tickets)
    ticketsByBooking.set(t.bookingId, [...(ticketsByBooking.get(t.bookingId) ?? []), t]);
  const paymentByBooking = new Map(payments.map((p) => [p.bookingId, p]));
  const byStatus = (s: BookingStatus) => bookings.filter((b) => b.status === s);
  const confirmed = byStatus(BookingStatus.CONFIRMED);
  const confirmedQty = confirmed.reduce((sum, b) => sum + b.quantity, 0);

  // I1: no oversell
  const expectedAvailable = event.capacity - event.soldCount - event.heldCount;
  const i1 =
    event.soldCount >= 0 &&
    event.heldCount >= 0 &&
    event.soldCount + event.heldCount <= event.capacity &&
    event.available === expectedAvailable &&
    event.available >= 0;
  checks.push({
    id: 'I1',
    name: 'No oversell',
    pass: i1,
    details: `sold ${event.soldCount} + held ${event.heldCount} <= capacity ${event.capacity}; available ${event.available} (expected ${expectedAvailable})`,
  });

  // I2: CONFIRMED <=> payment succeeded (and not refunded), with exactly `quantity` tickets
  const paidNotConfirmed: string[] = [];
  const confirmedNotPaid: string[] = [];
  const wrongTicketCount: string[] = [];
  const ticketsOnUnconfirmed: string[] = [];
  for (const b of bookings) {
    const p = paymentByBooking.get(b.bookingId);
    const paid = p !== undefined && !p.refunded;
    const isConfirmed = b.status === BookingStatus.CONFIRMED;
    const count = ticketsByBooking.get(b.bookingId)?.length ?? 0;
    if (isConfirmed && !paid) confirmedNotPaid.push(b.bookingId);
    // PAID is a transient state; only a FINAL non-confirmed booking holding money is a violation.
    if (!isConfirmed && paid && isFinalStatus(b.status)) paidNotConfirmed.push(b.bookingId);
    if (isConfirmed && (count !== b.quantity || (b.ticketIds?.length ?? 0) !== b.quantity)) {
      wrongTicketCount.push(b.bookingId);
    }
    if (!isConfirmed && count > 0) ticketsOnUnconfirmed.push(b.bookingId);
  }
  const i2Problems = [
    [confirmedNotPaid, 'confirmed without payment'],
    [paidNotConfirmed, 'charged but not confirmed (lost money)'],
    [wrongTicketCount, 'confirmed with wrong ticket count'],
    [ticketsOnUnconfirmed, 'tickets on unconfirmed booking'],
  ] as const;
  checks.push({
    id: 'I2',
    name: 'Ticket <=> payment',
    pass: i2Problems.every(([ids]) => ids.length === 0),
    details:
      i2Problems
        .filter(([ids]) => ids.length > 0)
        .map(([ids, label]) => `${ids.length} ${label}${sample(ids)}`)
        .join('; ') ||
      `${confirmed.length} confirmed bookings all paid with exact tickets; no charge without a ticket`,
  });

  // I3: every booking final within 15 minutes, nothing in flight
  const inFlight = bookings.filter((b) =>
    (IN_FLIGHT_STATUSES as readonly string[]).includes(b.status),
  );
  const slow = bookings.filter(
    (b) =>
      isFinalStatus(b.status) &&
      Date.parse(b.updatedAt) - Date.parse(b.createdAt) > MAX_SETTLE_MINUTES * 60_000,
  );
  checks.push({
    id: 'I3',
    name: 'No stuck holds',
    pass: inFlight.length === 0 && slow.length === 0,
    details:
      inFlight.length || slow.length
        ? `${inFlight.length} still in flight${sample(inFlight.map((b) => `${b.bookingId}(${b.status})`))}; ${slow.length} took > ${MAX_SETTLE_MINUTES} min${sample(slow.map((b) => b.bookingId))}`
        : `all ${bookings.length} bookings final within ${MAX_SETTLE_MINUTES} min`,
  });

  // I4: idempotency
  const seen = new Map<string, string>();
  const dupBookings: string[] = [];
  const badIds: string[] = [];
  for (const b of bookings) {
    const k = `${b.userId}\u0000${b.idempotencyKey}`;
    if (seen.has(k)) dupBookings.push(b.bookingId);
    seen.set(k, b.bookingId);
    if (b.bookingId !== deriveBookingId(b.userId, b.idempotencyKey)) badIds.push(b.bookingId);
  }
  const ticketIds = tickets.map((t) => t.ticketId);
  const dupTickets = ticketIds.length - new Set(ticketIds).size;
  const mismatches = input.loadTest?.duplicateMismatches ?? 0;
  checks.push({
    id: 'I4',
    name: 'Idempotency',
    pass: dupBookings.length === 0 && badIds.length === 0 && dupTickets === 0 && mismatches === 0,
    details: [
      `${dupBookings.length} duplicate bookings`,
      `${badIds.length} bookingIds not derived from the key`,
      `${dupTickets} duplicate tickets`,
      input.loadTest
        ? `${input.loadTest.duplicatesSent} duplicate requests sent, ${input.loadTest.duplicatesDeduplicated} returned the original booking, ${mismatches} mismatches`
        : 'no load-test data',
    ].join('; '),
  });

  // I5: conservation
  const i5 =
    confirmedQty === event.soldCount && event.heldCount === 0 && tickets.length === event.soldCount;
  checks.push({
    id: 'I5',
    name: 'Conservation',
    pass: i5,
    details: `sum(confirmed quantity) ${confirmedQty} vs soldCount ${event.soldCount}; heldCount ${event.heldCount}; tickets ${tickets.length}`,
  });

  // DLQs
  const dlqTotal = Object.values(dlqCounts).reduce((a, b) => a + b, 0);
  checks.push({
    id: 'DLQ',
    name: 'Dead-letter queues empty',
    pass: dlqTotal === 0,
    details: Object.entries(dlqCounts)
      .map(([name, n]) => `${name}: ${n}`)
      .join(', '),
  });

  const refunded = payments.filter((p) => p.refunded).length;
  const stats: Record<string, number | string> = {
    capacity: event.capacity,
    ticketsSold: event.soldCount,
    bookingsAccepted: bookings.length,
    confirmed: confirmed.length,
    rejectedSoldOut: byStatus(BookingStatus.REJECTED_SOLD_OUT).length,
    failedPayment: byStatus(BookingStatus.FAILED_PAYMENT).length,
    expired: byStatus(BookingStatus.EXPIRED).length,
    rejectedInvalid: byStatus(BookingStatus.REJECTED_INVALID).length,
    paymentsRefunded: refunded,
    eventSoldOutFlag: String(event.soldOut),
  };
  if (input.loadTest) {
    const lt = input.loadTest;
    Object.assign(stats, {
      totalRequests: lt.totalRequests,
      http202: lt.status202,
      http200: lt.status200,
      http409: lt.status409,
      http4xxOther: lt.status4xxOther,
      http5xx: lt.status5xx,
      duplicatesSent: lt.duplicatesSent,
      duplicatesDeduplicated: lt.duplicatesDeduplicated,
      p50ms: lt.latencyMs.p50,
      p95ms: lt.latencyMs.p95,
      p99ms: lt.latencyMs.p99,
      targetPeakRps: lt.targetPeakRps,
      avgRps: lt.avgRps,
      durationSeconds: lt.durationSeconds,
    });
  }

  return { eventId: event.eventId, pass: checks.every((c) => c.pass), checks, stats };
}

export function renderMarkdown(report: InvariantReport, generatedAt: string): string {
  const lines = [
    `# SurgeTix invariant report: ${report.eventId}`,
    '',
    `Generated: ${generatedAt}  `,
    `Overall: **${report.pass ? 'PASS' : 'FAIL'}**`,
    '',
    '| Check | Name | Result | Details |',
    '|---|---|---|---|',
    ...report.checks.map(
      (c) =>
        `| ${c.id} | ${c.name} | ${c.pass ? 'PASS' : '**FAIL**'} | ${c.details.replace(/\|/g, '\\|')} |`,
    ),
    '',
    '## Numbers',
    '',
    '| Metric | Value |',
    '|---|---|',
    ...Object.entries(report.stats).map(([k, v]) => `| ${k} | ${v} |`),
    '',
  ];
  return lines.join('\n');
}
