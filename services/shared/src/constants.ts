/** Fixed ticket price in cents (payments are simulated; see fake-payment). */
export const PRICE_PER_TICKET_CENTS = 2500;

/** Hard upper bound for maxPerBooking. Confirm writes 2 + quantity items in one transaction (limit 100). */
export const MAX_TICKETS_PER_BOOKING_LIMIT = 10;

export const EVENT_SOURCE = 'surgetix.booking';

export const DetailType = {
  BookingConfirmed: 'BookingConfirmed',
  BookingFailed: 'BookingFailed',
  TicketsIssued: 'TicketsIssued',
} as const;
export type DetailType = (typeof DetailType)[keyof typeof DetailType];

/** userId prefixes with special meaning (see fake-payment and notifier). */
export const UserPrefix = {
  LOADTEST: 'loadtest-',
  TEST_DECLINE: 'test-decline-',
  TEST_TIMEOUT: 'test-timeout-',
  TEST_SLOW: 'test-slow-',
  // Always approved, so happy-path integration tests are not flaky under the random
  // failureRate/timeoutRate of the dev config.
  TEST_SUCCESS: 'test-success-',
} as const;

export const ADMIN_GROUP = 'admins';
