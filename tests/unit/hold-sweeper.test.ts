import { mockClient } from 'aws-sdk-client-mock';
import {
  DynamoDBDocumentClient,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { TransactionCanceledException } from '@aws-sdk/client-dynamodb';
import { EventBridgeClient, PutEventsCommand } from '@aws-sdk/client-eventbridge';
import { beforeEach, describe, expect, it } from 'vitest';
import { handler } from '../../services/hold-sweeper/src/handler';

const ddb = mockClient(DynamoDBDocumentClient);
const eb = mockClient(EventBridgeClient);

const held = (id: string, quantity = 2) => ({
  bookingId: id,
  eventId: 'E1',
  userId: 'u',
  quantity,
  status: 'HELD',
  holdExpiresAt: '2020-01-01T00:00:00.000Z',
});

beforeEach(() => {
  ddb.reset();
  eb.reset();
  Object.assign(process.env, {
    EVENTS_TABLE: 'Events',
    BOOKINGS_TABLE: 'Bookings',
    EVENT_BUS_NAME: 'bus',
  });
  eb.on(PutEventsCommand).resolves({ FailedEntryCount: 0 });
});

describe('holdSweeper', () => {
  it('releases expired holds atomically and expires stale PENDING bookings', async () => {
    ddb
      .on(QueryCommand, { ExpressionAttributeValues: { ':s': 'HELD' } } as never)
      .resolves({ Items: [held('b1', 3)] });
    ddb.on(QueryCommand, { ExpressionAttributeValues: { ':s': 'PENDING' } } as never).resolves({
      Items: [{ ...held('b2'), status: 'PENDING' }],
    });
    ddb.on(TransactWriteCommand).resolves({});
    ddb.on(UpdateCommand).resolves({});

    const res = await handler();
    expect(res).toEqual({ releasedHolds: 1, expiredPending: 1, skipped: 0 });

    const tx = ddb.commandCalls(TransactWriteCommand)[0]!.args[0].input.TransactItems!;
    expect(tx[0]!.Update).toMatchObject({
      Key: { eventId: 'E1' },
      ConditionExpression: 'heldCount >= :q',
      ExpressionAttributeValues: { ':q': 3, ':f': false },
    });
    expect(tx[0]!.Update!.UpdateExpression).toContain('available = available + :q');
    expect(tx[1]!.Update).toMatchObject({
      Key: { bookingId: 'b1' },
      ConditionExpression: '#s = :held',
      ExpressionAttributeValues: expect.objectContaining({ ':expired': 'EXPIRED' }),
    });
    const upd = ddb.commandCalls(UpdateCommand)[0]!.args[0].input;
    expect(upd.ConditionExpression).toBe('#s = :pending');

    const entries = eb.commandCalls(PutEventsCommand)[0]!.args[0].input.Entries!;
    expect(entries.map((e) => JSON.parse(e.Detail!).reason)).toEqual([
      'HOLD_EXPIRED',
      'NEVER_PROCESSED',
    ]);
  });

  it('skips bookings the saga moved in the meantime (condition failure)', async () => {
    ddb
      .on(QueryCommand, { ExpressionAttributeValues: { ':s': 'HELD' } } as never)
      .resolves({ Items: [held('b1')] });
    ddb
      .on(QueryCommand, { ExpressionAttributeValues: { ':s': 'PENDING' } } as never)
      .resolves({ Items: [] });
    ddb
      .on(TransactWriteCommand)
      .rejects(new TransactionCanceledException({ message: 'cancelled', $metadata: {} }));
    const res = await handler();
    expect(res).toEqual({ releasedHolds: 0, expiredPending: 0, skipped: 1 });
    expect(eb.commandCalls(PutEventsCommand)).toHaveLength(0);
  });

  it('follows GSI pagination', async () => {
    ddb
      .on(QueryCommand, { ExpressionAttributeValues: { ':s': 'HELD' } } as never)
      .resolvesOnce({ Items: [held('b1')], LastEvaluatedKey: { bookingId: 'b1' } })
      .resolvesOnce({ Items: [held('b2')] });
    ddb
      .on(QueryCommand, { ExpressionAttributeValues: { ':s': 'PENDING' } } as never)
      .resolves({ Items: [] });
    ddb.on(TransactWriteCommand).resolves({});
    const res = await handler();
    expect(res.releasedHolds).toBe(2);
  });
});
