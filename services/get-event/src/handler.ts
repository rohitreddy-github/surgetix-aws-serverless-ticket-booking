/** GET /events/{eventId}: public (no auth). Returns the event and the computed availability. */
import { GetCommand } from '@aws-sdk/lib-dynamodb';
import {
  ErrorCode,
  IdParamSchema,
  ddb,
  json,
  notFound,
  requireEnv,
  toPublicEvent,
  withApiErrors,
  type EventItem,
} from '@surgetix/shared';

export const handler = withApiErrors(async (event) => {
  const eventId = IdParamSchema.parse(event.pathParameters?.eventId);
  const res = await ddb().send(
    new GetCommand({ TableName: requireEnv('EVENTS_TABLE'), Key: { eventId } }),
  );
  if (!res.Item) throw notFound(ErrorCode.EVENT_NOT_FOUND, `Event ${eventId} not found`);
  return json(200, toPublicEvent(res.Item as EventItem));
});
