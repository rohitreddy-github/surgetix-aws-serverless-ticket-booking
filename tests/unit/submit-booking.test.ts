import { mockClient } from 'aws-sdk-client-mock';
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
} from '@aws-sdk/lib-dynamodb';
import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { SQSClient, SendMessageCommand } from '@aws-sdk/client-sqs';
import { beforeEach, describe, expect, it } from 'vitest';
import { clearEventCache, handler } from '../../services/submit-booking/src/handler';
import { deriveBookingId, type EventItem } from '@surgetix/shared';
import { apiEvent, bodyOf } from './helpers/api-event';

const ddb = mockClient(DynamoDBDocumentClient);
const sqs = mockClient(SQSClient);

const KEY = 'idem-key-alice-0001';
const openEvent: EventItem = {
  eventId: 'EVT1',
  name: 'Show',
  venue: 'Hall',
  startsAt: '2030-01-01T00:00:00.000Z',
  saleOpensAt: '2020-01-01T00:00:00.000Z',
  capacity: 10,
  soldCount: 0,
  heldCount: 0,
  available: 10,
  maxPerBooking: 4,
  soldOut: false,
  version: 1,
  createdAt: '2020-01-01T00:00:00.000Z',
};
const request = (overrides: Partial<Parameters<typeof apiEvent>[0]> = {}) =>
  apiEvent({
    userId: 'alice',
    pathParameters: { eventId: 'EVT1' },
    headers: { 'Idempotency-Key': KEY },
    body: { quantity: 2 },
    ...overrides,
  });
const mockEvent = (e: EventItem | undefined) =>
  ddb.on(GetCommand, { TableName: 'Events' }).resolves(e ? { Item: e } : {});

beforeEach(() => {
  ddb.reset();
  sqs.reset();
  clearEventCache();
  Object.assign(process.env, {
    EVENTS_TABLE: 'Events',
    BOOKINGS_TABLE: 'Bookings',
    BOOKING_QUEUE_URL: 'https://sqs/queue',
    HOLD_MINUTES: '10',
  });
});

describe('submitBooking', () => {
  it('202: records a PENDING booking (conditional put) and enqueues it', async () => {
    mockEvent(openEvent);
    ddb.on(PutCommand).resolves({});
    sqs.on(SendMessageCommand).resolves({ MessageId: 'm1' });

    const res = await handler(request());
    const bookingId = deriveBookingId('alice', KEY);
    expect(res.statusCode).toBe(202);
    expect(bodyOf(res)).toEqual({
      bookingId,
      status: 'PENDING',
      statusUrl: `/bookings/${bookingId}`,
    });

    const put = ddb.commandCalls(PutCommand)[0]!.args[0].input;
    expect(put.ConditionExpression).toBe('attribute_not_exists(bookingId)');
    expect(put.Item).toMatchObject({
      bookingId,
      userId: 'alice',
      eventId: 'EVT1',
      quantity: 2,
      status: 'PENDING',
    });
    const msg = JSON.parse(sqs.commandCalls(SendMessageCommand)[0]!.args[0].input.MessageBody!);
    expect(msg).toEqual({ bookingId, eventId: 'EVT1', userId: 'alice', quantity: 2 });
  });

  it('200: a retry with the same Idempotency-Key returns the existing booking, no second message', async () => {
    mockEvent(openEvent);
    ddb
      .on(PutCommand)
      .rejects(new ConditionalCheckFailedException({ message: 'exists', $metadata: {} }));
    ddb.on(GetCommand, { TableName: 'Bookings' }).resolves({
      Item: { bookingId: 'x', eventId: 'EVT1', quantity: 2, status: 'CONFIRMED', userId: 'alice' },
    });
    const res = await handler(request());
    expect(res.statusCode).toBe(200);
    expect(bodyOf(res).status).toBe('CONFIRMED');
    expect(sqs.commandCalls(SendMessageCommand)).toHaveLength(0);
  });

  it('422: the same key reused for a DIFFERENT request', async () => {
    mockEvent(openEvent);
    ddb
      .on(PutCommand)
      .rejects(new ConditionalCheckFailedException({ message: 'exists', $metadata: {} }));
    ddb.on(GetCommand, { TableName: 'Bookings' }).resolves({
      Item: { bookingId: 'x', eventId: 'EVT1', quantity: 4, status: 'PENDING', userId: 'alice' },
    });
    const res = await handler(request());
    expect(res.statusCode).toBe(422);
    expect(bodyOf(res)).toMatchObject({ error: { code: 'IDEMPOTENCY_KEY_REUSED' } });
  });

  it('400: missing Idempotency-Key', async () => {
    const res = await handler(request({ headers: {} }));
    expect(res.statusCode).toBe(400);
    expect(bodyOf(res)).toMatchObject({ error: { code: 'MISSING_IDEMPOTENCY_KEY' } });
  });

  it('400: invalid body', async () => {
    const res = await handler(request({ body: { quantity: 0 } }));
    expect(res.statusCode).toBe(400);
    expect(bodyOf(res)).toMatchObject({ error: { code: 'VALIDATION_FAILED' } });
  });

  it('400: quantity above the event maxPerBooking', async () => {
    mockEvent({ ...openEvent, maxPerBooking: 1 });
    const res = await handler(request());
    expect(res.statusCode).toBe(400);
    expect(bodyOf(res)).toMatchObject({ error: { code: 'INVALID_QUANTITY' } });
  });

  it('404: unknown event', async () => {
    mockEvent(undefined);
    const res = await handler(request());
    expect(res.statusCode).toBe(404);
    expect(bodyOf(res)).toMatchObject({ error: { code: 'EVENT_NOT_FOUND' } });
  });

  it('409 SALE_NOT_OPEN before saleOpensAt', async () => {
    mockEvent({ ...openEvent, saleOpensAt: '2099-01-01T00:00:00.000Z' });
    ddb.on(GetCommand, { TableName: 'Bookings' }).resolves({});
    const res = await handler(request());
    expect(res.statusCode).toBe(409);
    expect(bodyOf(res)).toMatchObject({ error: { code: 'SALE_NOT_OPEN' } });
  });

  it('409 SOLD_OUT immediately (fast path, nothing written or enqueued)', async () => {
    mockEvent({ ...openEvent, soldOut: true });
    ddb.on(GetCommand, { TableName: 'Bookings' }).resolves({});
    const res = await handler(request());
    expect(res.statusCode).toBe(409);
    expect(bodyOf(res)).toMatchObject({ error: { code: 'SOLD_OUT' } });
    expect(ddb.commandCalls(PutCommand)).toHaveLength(0);
    expect(sqs.commandCalls(SendMessageCommand)).toHaveLength(0);
  });

  it('200 even when sold out, if this exact request was already accepted', async () => {
    mockEvent({ ...openEvent, soldOut: true });
    ddb.on(GetCommand, { TableName: 'Bookings' }).resolves({
      Item: { bookingId: 'x', eventId: 'EVT1', quantity: 2, status: 'CONFIRMED', userId: 'alice' },
    });
    const res = await handler(request());
    expect(res.statusCode).toBe(200);
  });

  it('caches the event for 5 s (one GetItem for two requests)', async () => {
    mockEvent(openEvent);
    ddb.on(PutCommand).resolves({});
    sqs.on(SendMessageCommand).resolves({});
    await handler(request());
    await handler(request({ headers: { 'Idempotency-Key': `${KEY}-2` } }));
    expect(ddb.commandCalls(GetCommand, { TableName: 'Events' })).toHaveLength(1);
  });

  it('503 and rollback of the PENDING record when SQS is unavailable', async () => {
    mockEvent(openEvent);
    ddb.on(PutCommand).resolves({});
    ddb.on(DeleteCommand).resolves({});
    sqs.on(SendMessageCommand).rejects(new Error('sqs down'));
    const res = await handler(request());
    expect(res.statusCode).toBe(503);
    const del = ddb.commandCalls(DeleteCommand)[0]!.args[0].input;
    expect(del.ConditionExpression).toBe('#s = :pending');
  });

  it('401 without caller identity', async () => {
    const res = await handler(request({ userId: undefined }));
    expect(res.statusCode).toBe(401);
  });
});
