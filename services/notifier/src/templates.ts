/** Pure e-mail templates (unit tested). */

export interface EmailContent {
  subject: string;
  text: string;
  html: string;
}

export interface TicketLink {
  ticketNumber: number;
  jsonUrl: string;
  qrUrl: string;
}

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function confirmedEmail(
  eventName: string,
  bookingId: string,
  links: TicketLink[],
): EmailContent {
  const lines = links.map(
    (l) => `Ticket ${l.ticketNumber}: QR code ${l.qrUrl}\n  Details: ${l.jsonUrl}`,
  );
  const items = links
    .map(
      (l) =>
        `<li>Ticket ${l.ticketNumber}: <a href="${escapeHtml(l.qrUrl)}">QR code</a> · ` +
        `<a href="${escapeHtml(l.jsonUrl)}">details</a></li>`,
    )
    .join('');
  return {
    subject: 'Your SurgeTix booking is confirmed',
    text:
      `Your booking ${bookingId} for "${eventName}" is confirmed.\n\n` +
      `${lines.join('\n')}\n\nLinks are valid for a limited time; you can always get fresh ` +
      `links from GET /bookings/${bookingId}.`,
    html:
      `<p>Your booking <code>${escapeHtml(bookingId)}</code> for <strong>${escapeHtml(eventName)}` +
      `</strong> is confirmed.</p><ul>${items}</ul>` +
      `<p>Links are valid for a limited time; you can always get fresh links from the API.</p>`,
  };
}

/** Human-readable failure reasons. Unknown reasons fall back to a generic sentence. */
export const FAILURE_MESSAGES: Record<string, string> = {
  SOLD_OUT: 'the event sold out',
  NOT_ENOUGH_TICKETS: 'there were not enough tickets left for your request',
  PAYMENT_DECLINED: 'your payment was declined',
  PAYMENT_TIMEOUT: 'the payment provider did not respond in time',
  PAYMENT_ERROR: 'the payment could not be processed',
  HOLD_EXPIRED: 'your ticket hold expired before payment completed',
  HOLD_EXPIRED_REFUNDED: 'your ticket hold expired before payment completed',
  NEVER_PROCESSED: 'we could not process your request in time',
  RESERVE_CONTENTION: 'demand was too high to reserve your tickets in time',
  EVENT_NOT_FOUND: 'the event no longer exists',
  INVALID_QUANTITY: 'the requested quantity is not allowed',
};

export function failureMessage(reason: string): string {
  return FAILURE_MESSAGES[reason] ?? 'an unexpected problem occurred';
}

export function failedEmail(bookingId: string, reason: string): EmailContent {
  const why = failureMessage(reason);
  // A refunded booking WAS charged and then refunded; all other failures never charged.
  const money =
    reason === 'HOLD_EXPIRED_REFUNDED'
      ? 'Your payment has been refunded in full.'
      : 'You were not charged.';
  return {
    subject: 'Your SurgeTix booking could not be completed',
    text: `Your booking ${bookingId} could not be completed: ${why}. ${money}`,
    html:
      `<p>Your booking <code>${escapeHtml(bookingId)}</code> could not be completed: ` +
      `${escapeHtml(why)}.</p><p>${escapeHtml(money)}</p>`,
  };
}
