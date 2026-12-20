/** GET /me/bookings: the caller's bookings, newest first (GSI byUser). */
import { QueryCommand } from '@aws-sdk/lib-dynamodb';
import {
  ddb,
  getCaller,
  json,
  requireEnv,
  toPublicBooking,
  withApiErrors,
  type BookingItem,
} from '@surgetix/shared';

const PAGE_SIZE = 50;

export const handler = withApiErrors(async (event) => {
  const caller = getCaller(event);
  const res = await ddb().send(
    new QueryCommand({
      TableName: requireEnv('BOOKINGS_TABLE'),
      IndexName: 'byUser',
      KeyConditionExpression: 'userId = :u',
      ExpressionAttributeValues: { ':u': caller.userId },
      ScanIndexForward: false,
      Limit: PAGE_SIZE,
    }),
  );
  const bookings = ((res.Items ?? []) as BookingItem[]).map(toPublicBooking);
  return json(200, { bookings, hasMore: res.LastEvaluatedKey !== undefined });
});
