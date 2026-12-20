import { createHash } from 'node:crypto';
import { ZodError } from 'zod';
import { describe, expect, it } from 'vitest';
import {
  CreateEventBodySchema,
  ErrorCode,
  HttpError,
  IdempotencyKeySchema,
  SubmitBookingBodySchema,
  deriveBookingId,
  getCaller,
  getHeader,
  parseGroupsClaim,
  parseJsonBody,
  parseTicketNumber,
  ticketIdsFor,
  ticketS3BaseKey,
  toErrorResponse,
  toPublicEvent,
  isAdmin,
  type EventItem,
} from '@surgetix/shared';

describe('deriveBookingId', () => {
  it('is the first 26 hex chars of sha256(userId:idempotencyKey)', () => {
    const expected = createHash('sha256').update('alice:key-123').digest('hex').slice(0, 26);
    expect(deriveBookingId('alice', 'key-123')).toBe(expected);
    expect(deriveBookingId('alice', 'key-123')).toMatch(/^[0-9a-f]{26}$/);
  });
  it('is stable for retries and differs across users and keys', () => {
    expect(deriveBookingId('alice', 'k1')).toBe(deriveBookingId('alice', 'k1'));
    expect(deriveBookingId('alice', 'k1')).not.toBe(deriveBookingId('bob', 'k1'));
    expect(deriveBookingId('alice', 'k1')).not.toBe(deriveBookingId('alice', 'k2'));
  });
  it('cannot be confused by the separator: keys may not contain ":"', () => {
    // ('a:b', 'c') and ('a', 'b:c') would hash the same input; Cognito usernames may contain
    // ":", so the key must not.
    expect(IdempotencyKeySchema.safeParse('has:colon-123').success).toBe(false);
  });
});

describe('zod schemas', () => {
  it('accepts a valid booking body and rejects bad quantities', () => {
    expect(SubmitBookingBodySchema.parse({ quantity: 2 })).toEqual({ quantity: 2 });
    for (const quantity of [0, -1, 1.5, 11, '2', null]) {
      expect(SubmitBookingBodySchema.safeParse({ quantity }).success).toBe(false);
    }
    expect(SubmitBookingBodySchema.safeParse({}).success).toBe(false);
  });
  it('validates idempotency keys', () => {
    expect(IdempotencyKeySchema.parse('6f1c0a1e-1b2c-4d5e-8f90-123456789abc')).toBeTruthy();
    expect(IdempotencyKeySchema.safeParse('short').success).toBe(false);
    expect(IdempotencyKeySchema.safeParse('x'.repeat(129)).success).toBe(false);
    expect(IdempotencyKeySchema.safeParse('has spaces in it').success).toBe(false);
  });
  it('validates create-event bodies and defaults maxPerBooking to 4', () => {
    const body = {
      name: 'Concert',
      venue: 'Arena',
      startsAt: '2027-01-10T18:00:00Z',
      saleOpensAt: '2027-01-01T10:00:00Z',
      capacity: 500,
    };
    expect(CreateEventBodySchema.parse(body).maxPerBooking).toBe(4);
    expect(CreateEventBodySchema.safeParse({ ...body, capacity: 0 }).success).toBe(false);
    expect(CreateEventBodySchema.safeParse({ ...body, startsAt: 'tomorrow' }).success).toBe(false);
    expect(
      CreateEventBodySchema.safeParse({ ...body, saleOpensAt: '2027-02-01T00:00:00Z' }).success,
    ).toBe(false);
  });
});

describe('error mapping', () => {
  it('maps HttpError to its status and code', () => {
    const res = toErrorResponse(new HttpError(409, ErrorCode.SOLD_OUT, 'gone'));
    expect(res).toEqual({
      statusCode: 409,
      body: { error: { code: 'SOLD_OUT', message: 'gone' } },
    });
  });
  it('maps ZodError to 400 VALIDATION_FAILED with details', () => {
    let zerr: unknown;
    try {
      SubmitBookingBodySchema.parse({ quantity: 0 });
    } catch (e) {
      zerr = e;
    }
    expect(zerr).toBeInstanceOf(ZodError);
    const res = toErrorResponse(zerr);
    expect(res.statusCode).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_FAILED');
    expect(res.body.error.details).toEqual([expect.objectContaining({ path: 'quantity' })]);
  });
  it('never leaks internal error messages', () => {
    const res = toErrorResponse(new Error('db password is hunter2'));
    expect(res.statusCode).toBe(500);
    expect(JSON.stringify(res.body)).not.toContain('hunter2');
  });
});

describe('http helpers', () => {
  it('reads headers case-insensitively', () => {
    expect(getHeader({ headers: { 'idempotency-key': 'abc' } }, 'Idempotency-Key')).toBe('abc');
    expect(getHeader({ headers: {} }, 'Idempotency-Key')).toBeUndefined();
  });
  it('parses JSON bodies (incl. base64) and rejects bad JSON', () => {
    expect(parseJsonBody({ body: '{"a":1}', isBase64Encoded: false })).toEqual({ a: 1 });
    const b64 = Buffer.from('{"a":2}').toString('base64');
    expect(parseJsonBody({ body: b64, isBase64Encoded: true })).toEqual({ a: 2 });
    expect(() => parseJsonBody({ body: '{nope', isBase64Encoded: false })).toThrow(HttpError);
    expect(() => parseJsonBody({ body: null, isBase64Encoded: false })).toThrow(HttpError);
  });
  it('parses the cognito:groups claim in its various shapes', () => {
    expect(parseGroupsClaim('admins')).toEqual(['admins']);
    expect(parseGroupsClaim('admins,ops')).toEqual(['admins', 'ops']);
    expect(parseGroupsClaim('[admins ops]')).toEqual(['admins', 'ops']);
    expect(parseGroupsClaim(['admins'])).toEqual(['admins']);
    expect(parseGroupsClaim(undefined)).toEqual([]);
  });
  it('reads the caller from authorizer claims', () => {
    const caller = getCaller({
      requestContext: {
        authorizer: { claims: { 'cognito:username': 'alice', 'cognito:groups': 'admins' } },
      },
    } as never);
    expect(caller).toEqual({ userId: 'alice', groups: ['admins'] });
    expect(isAdmin(caller)).toBe(true);
    expect(() => getCaller({ requestContext: {} } as never)).toThrow(HttpError);
  });
});

describe('tickets', () => {
  it('builds ticket ids and keys', () => {
    expect(ticketIdsFor('B', 3)).toEqual(['B#1', 'B#2', 'B#3']);
    expect(parseTicketNumber('B#3')).toBe(3);
    expect(() => parseTicketNumber('B#x')).toThrow();
    expect(ticketS3BaseKey('E', 'B', 'B#2')).toBe('tickets/E/B/B-2');
  });
});

describe('public event view', () => {
  it('computes available from the counters', () => {
    const e = { capacity: 10, soldCount: 3, heldCount: 2, available: 5 } as EventItem;
    expect(toPublicEvent(e).available).toBe(5);
  });
});
