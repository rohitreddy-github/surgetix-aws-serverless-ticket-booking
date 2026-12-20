import { describe, expect, it } from 'vitest';
import { decideReserveFailure } from '../../services/reserve-failure-inspector/src/decide';
import type { BookingItem, EventItem } from '@surgetix/shared';

const booking = (status: BookingItem['status']) => ({ bookingId: 'B', status }) as BookingItem;
const event = (available: number, maxPerBooking = 4) =>
  ({ eventId: 'E', available, maxPerBooking }) as EventItem;

describe('decideReserveFailure', () => {
  it('NOOP when the booking is gone or already past PENDING (duplicate execution)', () => {
    expect(decideReserveFailure(undefined, event(5), 1, 0, 8).outcome).toBe('NOOP');
    for (const s of ['HELD', 'PAID', 'CONFIRMED', 'EXPIRED'] as const) {
      expect(decideReserveFailure(booking(s), event(5), 1, 0, 8).outcome).toBe('NOOP');
    }
  });
  it('INVALID when the event is missing or the quantity is not allowed', () => {
    expect(decideReserveFailure(booking('PENDING'), undefined, 1, 0, 8)).toMatchObject({
      outcome: 'INVALID',
      finalStatus: 'REJECTED_INVALID',
    });
    expect(decideReserveFailure(booking('PENDING'), event(5, 2), 3, 0, 8).outcome).toBe('INVALID');
  });
  it('SOLD_OUT when fewer tickets are left than requested', () => {
    expect(decideReserveFailure(booking('PENDING'), event(0), 1, 0, 8)).toMatchObject({
      outcome: 'SOLD_OUT',
      reason: 'SOLD_OUT',
      finalStatus: 'REJECTED_SOLD_OUT',
    });
    expect(decideReserveFailure(booking('PENDING'), event(1), 2, 0, 8).reason).toBe(
      'NOT_ENOUGH_TICKETS',
    );
  });
  it('RETRY on a transient conflict (tickets still available), GAVE_UP at the limit', () => {
    expect(decideReserveFailure(booking('PENDING'), event(5), 2, 0, 8).outcome).toBe('RETRY');
    expect(decideReserveFailure(booking('PENDING'), event(5), 2, 6, 8).outcome).toBe('RETRY');
    expect(decideReserveFailure(booking('PENDING'), event(5), 2, 7, 8)).toMatchObject({
      outcome: 'GAVE_UP',
      finalStatus: 'EXPIRED',
    });
  });
});
