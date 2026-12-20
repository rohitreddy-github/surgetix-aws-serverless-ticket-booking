import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { IN_FLIGHT_STATUSES } from '@surgetix/shared';
import { queueDepth } from '../scripts/lib/checker';
import type { DeployedOutputs } from '../scripts/lib/outputs';

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));

/** In-flight (PENDING/HELD/PAID) bookings for one event, via the sparse status GSI. */
export async function countInFlight(out: DeployedOutputs, eventId: string): Promise<number> {
  let total = 0;
  for (const status of IN_FLIGHT_STATUSES) {
    let startKey: Record<string, unknown> | undefined;
    do {
      const res = await ddb.send(
        new QueryCommand({
          TableName: out.bookingsTable,
          IndexName: 'byStatusHoldExpiry',
          KeyConditionExpression: '#s = :s',
          FilterExpression: 'eventId = :e',
          ExpressionAttributeNames: { '#s': 'status' },
          ExpressionAttributeValues: { ':s': status, ':e': eventId },
          Select: 'COUNT',
          ExclusiveStartKey: startKey,
        }),
      );
      total += res.Count ?? 0;
      startKey = res.LastEvaluatedKey;
    } while (startKey);
  }
  return total;
}

/**
 * Wait until the system has settled: 0 in-flight bookings for the event AND an empty
 * booking queue, seen twice in a row (the GSI is eventually consistent). Max 15 minutes.
 */
export async function waitForSettle(
  out: DeployedOutputs,
  eventId: string,
  maxMinutes = 15,
  pollSeconds = 15,
): Promise<{ settled: boolean; waitedSeconds: number }> {
  const start = Date.now();
  let cleanPolls = 0;
  while (Date.now() - start < maxMinutes * 60_000) {
    const [inFlight, queued] = await Promise.all([
      countInFlight(out, eventId),
      queueDepth(out.bookingQueueUrl),
    ]);
    const waited = Math.round((Date.now() - start) / 1000);
    console.log(
      `  [settle +${waited}s] in-flight bookings: ${inFlight}, queued messages: ${queued}`,
    );
    cleanPolls = inFlight === 0 && queued === 0 ? cleanPolls + 1 : 0;
    if (cleanPolls >= 2) return { settled: true, waitedSeconds: waited };
    await new Promise((r) => setTimeout(r, pollSeconds * 1000));
  }
  return { settled: false, waitedSeconds: Math.round((Date.now() - start) / 1000) };
}
