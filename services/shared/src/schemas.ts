import { z } from 'zod';
import { MAX_TICKETS_PER_BOOKING_LIMIT } from './constants';

export const SubmitBookingBodySchema = z.object({
  quantity: z.number().int().min(1).max(MAX_TICKETS_PER_BOOKING_LIMIT),
});
export type SubmitBookingBody = z.infer<typeof SubmitBookingBodySchema>;

export const IdempotencyKeySchema = z
  .string()
  .trim()
  .min(8, 'Idempotency-Key must be at least 8 characters')
  .max(128, 'Idempotency-Key must be at most 128 characters')
  // No ":" allowed: bookingId hashes `${userId}:${key}`, and Cognito usernames MAY contain
  // ":". Banning it in keys makes the last ":" an unambiguous separator (no cross-user collisions).
  .regex(
    /^[A-Za-z0-9_\-.]+$/,
    'Idempotency-Key may only contain letters, digits, "-", "_" and "."',
  );

export const IsoDateTimeSchema = z.iso.datetime({ offset: true });

export const CreateEventBodySchema = z
  .object({
    name: z.string().trim().min(1).max(200),
    venue: z.string().trim().min(1).max(200),
    startsAt: IsoDateTimeSchema,
    capacity: z.number().int().min(1).max(1_000_000),
    maxPerBooking: z.number().int().min(1).max(MAX_TICKETS_PER_BOOKING_LIMIT).default(4),
    saleOpensAt: IsoDateTimeSchema,
  })
  .refine((e) => Date.parse(e.saleOpensAt) <= Date.parse(e.startsAt), {
    message: 'saleOpensAt must not be after startsAt',
    path: ['saleOpensAt'],
  });
export type CreateEventBody = z.infer<typeof CreateEventBodySchema>;

/** Path parameter ids: ULIDs for events, 26 hex chars for bookings. Kept permissive but bounded. */
export const IdParamSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9]+$/);
