/** ticketId = `<bookingId>#<n>` for n = 1..quantity (spec §7.3). */
export function ticketIdFor(bookingId: string, ticketNumber: number): string {
  return `${bookingId}#${ticketNumber}`;
}

export function ticketIdsFor(bookingId: string, quantity: number): string[] {
  return Array.from({ length: quantity }, (_, i) => ticketIdFor(bookingId, i + 1));
}

export function parseTicketNumber(ticketId: string): number {
  const n = Number(ticketId.split('#').pop());
  if (!Number.isInteger(n) || n < 1) throw new Error(`Invalid ticketId: ${ticketId}`);
  return n;
}

/**
 * S3 key prefix for a ticket's files (without extension).
 * `#` is replaced with `-` because `#` is awkward in URLs and S3 console paths.
 */
export function ticketS3BaseKey(eventId: string, bookingId: string, ticketId: string): string {
  return `tickets/${eventId}/${bookingId}/${ticketId.replace('#', '-')}`;
}
