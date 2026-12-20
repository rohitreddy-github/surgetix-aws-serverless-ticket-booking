import { EventBridgeClient, PutEventsCommand } from '@aws-sdk/client-eventbridge';
import type { DetailType } from './constants';
import { EVENT_SOURCE } from './constants';
import { tracer } from './observability';

export interface BookingConfirmedDetail {
  bookingId: string;
  eventId: string;
  userId: string;
  quantity: number;
  ticketIds: string[];
}

export interface BookingFailedDetail {
  bookingId: string;
  eventId: string;
  userId: string;
  quantity: number;
  reason: string;
}

export interface TicketsIssuedDetail {
  bookingId: string;
  eventId: string;
  userId: string;
  eventName: string;
  tickets: { ticketId: string; ticketNumber: number; s3Key: string }[];
}

let client: EventBridgeClient | undefined;
function eventBridge(): EventBridgeClient {
  client ??= tracer.captureAWSv3Client(new EventBridgeClient({}));
  return client;
}

/** Publish domain events on the custom bus. Throws if any entry fails (so callers retry). */
export async function publishEvents(
  busName: string,
  entries: { detailType: DetailType; detail: object }[],
): Promise<void> {
  for (let i = 0; i < entries.length; i += 10) {
    const chunk = entries.slice(i, i + 10);
    const res = await eventBridge().send(
      new PutEventsCommand({
        Entries: chunk.map((e) => ({
          EventBusName: busName,
          Source: EVENT_SOURCE,
          DetailType: e.detailType,
          Detail: JSON.stringify(e.detail),
        })),
      }),
    );
    if ((res.FailedEntryCount ?? 0) > 0) {
      throw new Error(`PutEvents failed for ${res.FailedEntryCount} entries`);
    }
  }
}
