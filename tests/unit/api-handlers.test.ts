import { mockClient } from 'aws-sdk-client-mock';
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
} from '@aws-sdk/lib-dynamodb';
import { beforeEach, describe, expect, it } from 'vitest';
import { handler as getBooking } from '../../services/get-booking/src/handler';
import { handler as createEvent } from '../../services/create-event/src/handler';
import { handler as getEvent } from '../../services/get-event/src/handler';
import { handler as listMyBookings } from '../../services/list-my-bookings/src/handler';
import { apiEvent, bodyOf } from './helpers/api-event';

const ddb = mockClient(DynamoDBDocumentClient);

beforeEach(() => {
  ddb.reset();
  Object.assign(process.env, {
    EVENTS_TABLE: 'Events',
    BOOKINGS_TABLE: 'Bookings',
    TICKETS_TABLE: 'Tickets',
    TICKETS_BUCKET: 'bucket',
    AWS_ACCESS_KEY_ID: 'test',
    AWS_SECRET_ACCESS_KEY: 'test',
  });
});

const booking = {
  bookingId: 'b1',
  userId: 'alice',
  eventId: 'E1',
  quantity: 2,
  status: 'CONFIRMED',
  idempotencyKey: 'secret-ish',
  executionArn: 'arn:x',
  createdAt: 't',
  updatedAt: 't',
  ticketIds: ['b1#1', 'b1#2'],
};

describe('getBooking', () => {
  it("404 for another user's booking (does not reveal it exists)", async () => {
    ddb.on(GetCommand).resolves({ Item: booking });
    const res = await getBooking(
      apiEvent({ userId: 'mallory', pathParameters: { bookingId: 'b1' } }),
    );
    expect(res.statusCode).toBe(404);
  });

  it('returns the booking with presigned ticket links once confirmed', async () => {
    ddb.on(GetCommand).resolves({ Item: booking });
    ddb.on(QueryCommand).resolves({
      Items: [
        {
          ticketId: 'b1#2',
          ticketNumber: 2,
          bookingId: 'b1',
          eventId: 'E1',
          s3Key: 'tickets/E1/b1/b1-2',
        },
        {
          ticketId: 'b1#1',
          ticketNumber: 1,
          bookingId: 'b1',
          eventId: 'E1',
          s3Key: 'tickets/E1/b1/b1-1',
        },
      ],
    });
    const res = await getBooking(
      apiEvent({ userId: 'alice', pathParameters: { bookingId: 'b1' } }),
    );
    expect(res.statusCode).toBe(200);
    const body = bodyOf(res) as { tickets: { ticketNumber: number; qrUrl: string }[] };
    expect(body).not.toHaveProperty('idempotencyKey');
    expect(body).not.toHaveProperty('executionArn');
    expect(body.tickets.map((t) => t.ticketNumber)).toEqual([1, 2]);
    expect(body.tickets[0]!.qrUrl).toContain('tickets/E1/b1/b1-1.png');
    expect(body.tickets[0]!.qrUrl).toContain('X-Amz-Signature');
  });
});

describe('listMyBookings', () => {
  it('queries the byUser GSI newest first', async () => {
    ddb.on(QueryCommand).resolves({ Items: [booking] });
    const res = await listMyBookings(apiEvent({ userId: 'alice' }));
    expect(res.statusCode).toBe(200);
    const q = ddb.commandCalls(QueryCommand)[0]!.args[0].input;
    expect(q).toMatchObject({ IndexName: 'byUser', ScanIndexForward: false });
    expect((bodyOf(res).bookings as unknown[]).length).toBe(1);
  });
});

describe('createEvent', () => {
  const body = {
    name: 'Concert',
    venue: 'Arena',
    startsAt: '2027-01-10T18:00:00Z',
    saleOpensAt: '2027-01-01T10:00:00Z',
    capacity: 500,
  };
  it('403 for non-admins', async () => {
    const res = await createEvent(apiEvent({ userId: 'alice', body }));
    expect(res.statusCode).toBe(403);
    expect(ddb.commandCalls(PutCommand)).toHaveLength(0);
  });
  it('201 for admins, with counters at zero and available = capacity', async () => {
    ddb.on(PutCommand).resolves({});
    const res = await createEvent(apiEvent({ userId: 'admin', groups: 'admins', body }));
    expect(res.statusCode).toBe(201);
    const item = ddb.commandCalls(PutCommand)[0]!.args[0].input.Item!;
    expect(item).toMatchObject({
      capacity: 500,
      soldCount: 0,
      heldCount: 0,
      available: 500,
      maxPerBooking: 4,
      soldOut: false,
    });
    expect(item.eventId).toMatch(/^[0-9A-Z]{26}$/);
  });
});

describe('getEvent (public)', () => {
  it('returns availability, 404 when missing', async () => {
    ddb.on(GetCommand).resolvesOnce({
      Item: {
        eventId: 'E1',
        name: 'n',
        capacity: 10,
        soldCount: 4,
        heldCount: 1,
        available: 5,
        soldOut: false,
      },
    });
    const res = await getEvent(apiEvent({ pathParameters: { eventId: 'E1' } }));
    expect(res.statusCode).toBe(200);
    expect(bodyOf(res)).toMatchObject({ available: 5, capacity: 10 });
    ddb.on(GetCommand).resolves({});
    expect((await getEvent(apiEvent({ pathParameters: { eventId: 'NOPE' } }))).statusCode).toBe(
      404,
    );
  });
});
