/** GET /bookings/{bookingId}: the owner polls their booking status (ticket links once confirmed). */
import { GetCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { S3Client } from '@aws-sdk/client-s3';
import {
  BookingStatus,
  ErrorCode,
  IdParamSchema,
  ddb,
  getCaller,
  json,
  logger,
  notFound,
  presignTicketLinks,
  requireEnv,
  toPublicBooking,
  tracer,
  withApiErrors,
  type BookingItem,
  type TicketItem,
  type TicketLinks,
} from '@surgetix/shared';

const s3 = tracer.captureAWSv3Client(new S3Client({}));
const LINK_TTL_SECONDS = 15 * 60;

export const handler = withApiErrors(async (event) => {
  const caller = getCaller(event);
  const bookingId = IdParamSchema.parse(event.pathParameters?.bookingId);
  logger.appendKeys({ bookingId });

  const res = await ddb().send(
    new GetCommand({ TableName: requireEnv('BOOKINGS_TABLE'), Key: { bookingId } }),
  );
  const booking = res.Item as BookingItem | undefined;
  // 404 (not 403) for other users' bookings: do not reveal that the id exists.
  if (!booking || booking.userId !== caller.userId) {
    throw notFound(ErrorCode.BOOKING_NOT_FOUND, `Booking ${bookingId} not found`);
  }

  let tickets: TicketLinks[] | undefined;
  if (booking.status === BookingStatus.CONFIRMED) {
    const t = await ddb().send(
      new QueryCommand({
        TableName: requireEnv('TICKETS_TABLE'),
        IndexName: 'byBooking',
        KeyConditionExpression: 'bookingId = :b',
        ExpressionAttributeValues: { ':b': bookingId },
      }),
    );
    const items = ((t.Items ?? []) as TicketItem[]).sort((a, b) => a.ticketNumber - b.ticketNumber);
    // Only tickets whose files were generated (s3Key set by ticketGenerator) get links.
    tickets = await Promise.all(
      items
        .filter((i) => i.s3Key)
        .map((i) => presignTicketLinks(s3, requireEnv('TICKETS_BUCKET'), i, LINK_TTL_SECONDS)),
    );
  }

  return json(200, { ...toPublicBooking(booking), ...(tickets ? { tickets } : {}) });
});
