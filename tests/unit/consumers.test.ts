import { mockClient } from 'aws-sdk-client-mock';
import {
  BatchGetCommand,
  DynamoDBDocumentClient,
  GetCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { EventBridgeClient, PutEventsCommand } from '@aws-sdk/client-eventbridge';
import { SESv2Client, SendEmailCommand } from '@aws-sdk/client-sesv2';
import {
  AdminGetUserCommand,
  CognitoIdentityProviderClient,
} from '@aws-sdk/client-cognito-identity-provider';
import type { EventBridgeEvent } from 'aws-lambda';
import { beforeEach, describe, expect, it } from 'vitest';
import { handler as ticketGenerator } from '../../services/ticket-generator/src/handler';
import { handler as notifier } from '../../services/notifier/src/handler';
import { handler as inspector } from '../../services/reserve-failure-inspector/src/handler';

const ddb = mockClient(DynamoDBDocumentClient);
const s3 = mockClient(S3Client);
const eb = mockClient(EventBridgeClient);
const ses = mockClient(SESv2Client);
const cognito = mockClient(CognitoIdentityProviderClient);

beforeEach(() => {
  for (const m of [ddb, s3, eb, ses, cognito]) m.reset();
  Object.assign(process.env, {
    EVENTS_TABLE: 'Events',
    BOOKINGS_TABLE: 'Bookings',
    TICKETS_TABLE: 'Tickets',
    TICKETS_BUCKET: 'bucket',
    EVENT_BUS_NAME: 'bus',
    USER_POOL_ID: 'pool',
    SES_FROM_EMAIL: 'tickets@example.org',
    AWS_ACCESS_KEY_ID: 'test',
    AWS_SECRET_ACCESS_KEY: 'test',
  });
  eb.on(PutEventsCommand).resolves({ FailedEntryCount: 0 });
});

const ebEvent = <T extends string, D>(detailType: T, detail: D) =>
  ({ 'detail-type': detailType, detail }) as unknown as EventBridgeEvent<T, D>;

describe('ticketGenerator', () => {
  it('writes JSON + QR PNG per ticket, records s3Key, emits TicketsIssued', async () => {
    ddb.on(GetCommand).resolves({ Item: { eventId: 'E1', name: 'Concert' } });
    ddb.on(BatchGetCommand).resolves({
      Responses: { Tickets: [{ ticketId: 'B1#1', issuedAt: '2026-12-20T10:00:00.000Z' }] },
    });
    ddb.on(UpdateCommand).resolves({});
    s3.on(PutObjectCommand).resolves({});

    await ticketGenerator(
      ebEvent('BookingConfirmed', {
        bookingId: 'B1',
        eventId: 'E1',
        userId: 'alice',
        quantity: 2,
        ticketIds: ['B1#1', 'B1#2'],
      }),
    );

    const keys = s3.commandCalls(PutObjectCommand).map((c) => c.args[0].input.Key);
    expect(keys.sort()).toEqual([
      'tickets/E1/B1/B1-1.json',
      'tickets/E1/B1/B1-1.png',
      'tickets/E1/B1/B1-2.json',
      'tickets/E1/B1/B1-2.png',
    ]);
    const json = s3
      .commandCalls(PutObjectCommand)
      .find((c) => c.args[0].input.Key === 'tickets/E1/B1/B1-1.json')!.args[0].input;
    expect(JSON.parse(String(json.Body))).toEqual({
      ticketId: 'B1#1',
      eventName: 'Concert',
      ticketNumber: 1,
      userId: 'alice',
      issuedAt: '2026-12-20T10:00:00.000Z',
    });
    const png = s3
      .commandCalls(PutObjectCommand)
      .find((c) => c.args[0].input.Key === 'tickets/E1/B1/B1-1.png')!.args[0].input;
    expect((png.Body as Buffer).subarray(1, 4).toString()).toBe('PNG');

    expect(ddb.commandCalls(UpdateCommand)).toHaveLength(2);
    const entry = eb.commandCalls(PutEventsCommand)[0]!.args[0].input.Entries![0]!;
    expect(entry.DetailType).toBe('TicketsIssued');
    expect(JSON.parse(entry.Detail!).tickets).toHaveLength(2);
  });
});

describe('notifier', () => {
  const failed = (userId: string) =>
    ebEvent('BookingFailed', {
      bookingId: 'B1',
      eventId: 'E1',
      userId,
      quantity: 1,
      reason: 'PAYMENT_DECLINED',
    });

  it('skips load-test users without calling Cognito or SES', async () => {
    await notifier(failed('loadtest-0001'));
    expect(cognito.commandCalls(AdminGetUserCommand)).toHaveLength(0);
    expect(ses.commandCalls(SendEmailCommand)).toHaveLength(0);
  });

  it('e-mails the failure reason to the address from Cognito', async () => {
    cognito
      .on(AdminGetUserCommand)
      .resolves({ UserAttributes: [{ Name: 'email', Value: 'alice@example.org' }] });
    ses.on(SendEmailCommand).resolves({ MessageId: 'm1' });
    await notifier(failed('alice'));
    const input = ses.commandCalls(SendEmailCommand)[0]!.args[0].input;
    expect(input.Destination?.ToAddresses).toEqual(['alice@example.org']);
    expect(input.FromEmailAddress).toBe('tickets@example.org');
    expect(input.Content?.Simple?.Body?.Text?.Data).toContain('You were not charged.');
  });

  it('drops (does not retry) messages SES rejects in the sandbox', async () => {
    cognito
      .on(AdminGetUserCommand)
      .resolves({ UserAttributes: [{ Name: 'email', Value: 'x@example.org' }] });
    const rejected = Object.assign(new Error('Email address is not verified'), {
      name: 'MessageRejected',
    });
    ses.on(SendEmailCommand).rejects(rejected);
    await expect(notifier(failed('alice'))).resolves.toBeUndefined();
  });

  it('rethrows other SES errors so Lambda retries / DLQs them', async () => {
    cognito
      .on(AdminGetUserCommand)
      .resolves({ UserAttributes: [{ Name: 'email', Value: 'x@example.org' }] });
    ses.on(SendEmailCommand).rejects(new Error('Throttling'));
    await expect(notifier(failed('alice'))).rejects.toThrow('Throttling');
  });
});

describe('reserveFailureInspector handler', () => {
  const input = { bookingId: 'B1', eventId: 'E1', quantity: 2, attempt: 0, maxAttempts: 8 };

  it('SOLD_OUT: rejects the booking (conditional on PENDING) and raises the soldOut flag', async () => {
    ddb
      .on(GetCommand, { TableName: 'Bookings' })
      .resolves({ Item: { bookingId: 'B1', status: 'PENDING' } });
    ddb.on(GetCommand, { TableName: 'Events' }).resolves({
      Item: { eventId: 'E1', available: 0, maxPerBooking: 4 },
    });
    ddb.on(UpdateCommand).resolves({});
    const res = await inspector(input);
    expect(res).toEqual({ outcome: 'SOLD_OUT', reason: 'SOLD_OUT' });
    const [bookingUpdate, eventUpdate] = ddb
      .commandCalls(UpdateCommand)
      .map((c) => c.args[0].input);
    expect(bookingUpdate).toMatchObject({
      ConditionExpression: '#s = :pending',
      ExpressionAttributeValues: expect.objectContaining({ ':final': 'REJECTED_SOLD_OUT' }),
    });
    expect(eventUpdate).toMatchObject({
      ConditionExpression: 'available <= :zero AND soldOut = :f',
    });
  });

  it('returns NOOP when the booking moved concurrently', async () => {
    ddb
      .on(GetCommand, { TableName: 'Bookings' })
      .resolves({ Item: { bookingId: 'B1', status: 'PENDING' } });
    ddb.on(GetCommand, { TableName: 'Events' }).resolves({
      Item: { eventId: 'E1', available: 0, maxPerBooking: 4 },
    });
    ddb
      .on(UpdateCommand)
      .rejects(new ConditionalCheckFailedException({ message: 'moved', $metadata: {} }));
    expect(await inspector(input)).toEqual({ outcome: 'NOOP', reason: 'MOVED_CONCURRENTLY' });
  });

  it('RETRY writes nothing', async () => {
    ddb
      .on(GetCommand, { TableName: 'Bookings' })
      .resolves({ Item: { bookingId: 'B1', status: 'PENDING' } });
    ddb.on(GetCommand, { TableName: 'Events' }).resolves({
      Item: { eventId: 'E1', available: 10, maxPerBooking: 4 },
    });
    expect((await inspector(input)).outcome).toBe('RETRY');
    expect(ddb.commandCalls(UpdateCommand)).toHaveLength(0);
  });
});
