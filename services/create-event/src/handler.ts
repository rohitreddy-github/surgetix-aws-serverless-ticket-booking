/** POST /admin/events: admins (Cognito group "admins") create an event with zeroed counters. */
import { PutCommand } from '@aws-sdk/lib-dynamodb';
import { ulid } from 'ulid';
import {
  CreateEventBodySchema,
  ddb,
  forbidden,
  getCaller,
  isAdmin,
  json,
  logger,
  parseJsonBody,
  requireEnv,
  withApiErrors,
  type CreateEventBody,
  type EventItem,
} from '@surgetix/shared';

export function newEventItem(body: CreateEventBody, eventId: string, now: Date): EventItem {
  return {
    eventId,
    name: body.name,
    venue: body.venue,
    startsAt: new Date(body.startsAt).toISOString(),
    saleOpensAt: new Date(body.saleOpensAt).toISOString(),
    capacity: body.capacity,
    soldCount: 0,
    heldCount: 0,
    available: body.capacity,
    maxPerBooking: body.maxPerBooking,
    soldOut: false,
    version: 1,
    createdAt: now.toISOString(),
  };
}

export const handler = withApiErrors(async (event) => {
  const caller = getCaller(event);
  if (!isAdmin(caller)) throw forbidden('Only admins can create events');
  const body = CreateEventBodySchema.parse(parseJsonBody(event));
  const item = newEventItem(body, ulid(), new Date());
  await ddb().send(
    new PutCommand({
      TableName: requireEnv('EVENTS_TABLE'),
      Item: item,
      ConditionExpression: 'attribute_not_exists(eventId)',
    }),
  );
  logger.info('Event created', { eventId: item.eventId, capacity: item.capacity });
  return json(201, item);
});
