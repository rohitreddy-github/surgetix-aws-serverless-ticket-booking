/**
 * ticketGenerator: on BookingConfirmed, writes one JSON + one QR PNG per ticket to S3,
 * records the s3Key on the Tickets item, then emits TicketsIssued.
 * Safe to run twice (EventBridge is at-least-once): the same keys are simply overwritten.
 */
import { BatchGetCommand, GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import type { Context, EventBridgeEvent } from 'aws-lambda';
import QRCode from 'qrcode';
import {
  DetailType,
  ddb,
  logger,
  parseTicketNumber,
  publishEvents,
  requireEnv,
  startInvocation,
  ticketS3BaseKey,
  tracer,
  type BookingConfirmedDetail,
  type EventItem,
  type TicketItem,
  type TicketsIssuedDetail,
} from '@surgetix/shared';

const s3 = tracer.captureAWSv3Client(new S3Client({}));

export interface TicketDocument {
  ticketId: string;
  eventName: string;
  ticketNumber: number;
  userId: string;
  issuedAt: string;
}

export function buildTicketDocument(
  ticketId: string,
  eventName: string,
  userId: string,
  issuedAt: string,
): TicketDocument {
  return { ticketId, eventName, ticketNumber: parseTicketNumber(ticketId), userId, issuedAt };
}

async function loadTickets(ticketIds: string[]): Promise<Map<string, TicketItem>> {
  const res = await ddb().send(
    new BatchGetCommand({
      RequestItems: {
        [requireEnv('TICKETS_TABLE')]: {
          Keys: ticketIds.map((ticketId) => ({ ticketId })),
          ConsistentRead: true,
        },
      },
    }),
  );
  const items = (res.Responses?.[requireEnv('TICKETS_TABLE')] ?? []) as TicketItem[];
  return new Map(items.map((t) => [t.ticketId, t]));
}

export async function handler(
  event: EventBridgeEvent<'BookingConfirmed', BookingConfirmedDetail>,
  context?: Context,
): Promise<void> {
  startInvocation(context);
  const { bookingId, eventId, userId, ticketIds } = event.detail;
  logger.appendKeys({ bookingId, eventId });

  const [ev, stored] = await Promise.all([
    ddb().send(new GetCommand({ TableName: requireEnv('EVENTS_TABLE'), Key: { eventId } })),
    loadTickets(ticketIds),
  ]);
  const eventName = (ev.Item as EventItem | undefined)?.name ?? 'SurgeTix event';
  const bucket = requireEnv('TICKETS_BUCKET');

  const issued: TicketsIssuedDetail['tickets'] = [];
  for (const ticketId of ticketIds) {
    const issuedAt = stored.get(ticketId)?.issuedAt ?? new Date().toISOString();
    const doc = buildTicketDocument(ticketId, eventName, userId, issuedAt);
    const base = ticketS3BaseKey(eventId, bookingId, ticketId);
    const png = await QRCode.toBuffer(ticketId, { type: 'png', width: 320, margin: 2 });
    await Promise.all([
      s3.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: `${base}.json`,
          Body: JSON.stringify(doc, null, 2),
          ContentType: 'application/json',
        }),
      ),
      s3.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: `${base}.png`,
          Body: png,
          ContentType: 'image/png',
        }),
      ),
    ]);
    await ddb().send(
      new UpdateCommand({
        TableName: requireEnv('TICKETS_TABLE'),
        Key: { ticketId },
        UpdateExpression: 'SET s3Key = :k',
        ConditionExpression: 'attribute_exists(ticketId)',
        ExpressionAttributeValues: { ':k': base },
      }),
    );
    issued.push({ ticketId, ticketNumber: doc.ticketNumber, s3Key: base });
  }

  const detail: TicketsIssuedDetail = { bookingId, eventId, userId, eventName, tickets: issued };
  await publishEvents(requireEnv('EVENT_BUS_NAME'), [
    { detailType: DetailType.TicketsIssued, detail },
  ]);
  logger.info('Tickets issued', { count: issued.length });
}
