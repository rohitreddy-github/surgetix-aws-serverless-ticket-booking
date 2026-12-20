/**
 * notifier: e-mails the user on TicketsIssued (with presigned ticket links) and on
 * BookingFailed. Load-test users (userId "loadtest-*") are skipped: the SES sandbox only
 * delivers to verified addresses and allows roughly 200 e-mails/day.
 */
import {
  AdminGetUserCommand,
  CognitoIdentityProviderClient,
} from '@aws-sdk/client-cognito-identity-provider';
import { S3Client } from '@aws-sdk/client-s3';
import { SESv2Client, SendEmailCommand } from '@aws-sdk/client-sesv2';
import type { Context, EventBridgeEvent } from 'aws-lambda';
import {
  DetailType,
  UserPrefix,
  logger,
  presignTicketLinks,
  requireEnv,
  startInvocation,
  tracer,
  type BookingFailedDetail,
  type TicketsIssuedDetail,
} from '@surgetix/shared';
import { confirmedEmail, failedEmail, type EmailContent } from './templates';

const cognito = tracer.captureAWSv3Client(new CognitoIdentityProviderClient({}));
const s3 = tracer.captureAWSv3Client(new S3Client({}));
const ses = tracer.captureAWSv3Client(new SESv2Client({}));
const LINK_TTL_SECONDS = 24 * 60 * 60;

type NotifierEvent =
  | EventBridgeEvent<'TicketsIssued', TicketsIssuedDetail>
  | EventBridgeEvent<'BookingFailed', BookingFailedDetail>;

async function lookupEmail(userId: string): Promise<string | undefined> {
  try {
    const res = await cognito.send(
      new AdminGetUserCommand({ UserPoolId: requireEnv('USER_POOL_ID'), Username: userId }),
    );
    return res.UserAttributes?.find((a) => a.Name === 'email')?.Value;
  } catch (err) {
    if (err instanceof Error && err.name === 'UserNotFoundException') return undefined;
    throw err;
  }
}

async function buildEmail(event: NotifierEvent): Promise<EmailContent> {
  if (event['detail-type'] === DetailType.TicketsIssued) {
    const d = event.detail as TicketsIssuedDetail;
    const links = await Promise.all(
      d.tickets.map((t) =>
        presignTicketLinks(
          s3,
          requireEnv('TICKETS_BUCKET'),
          {
            ticketId: t.ticketId,
            ticketNumber: t.ticketNumber,
            s3Key: t.s3Key,
            bookingId: d.bookingId,
            eventId: d.eventId,
            userId: d.userId,
            issuedAt: '',
          },
          LINK_TTL_SECONDS,
        ),
      ),
    );
    return confirmedEmail(d.eventName, d.bookingId, links);
  }
  const d = event.detail as BookingFailedDetail;
  return failedEmail(d.bookingId, d.reason);
}

export async function handler(event: NotifierEvent, context?: Context): Promise<void> {
  startInvocation(context);
  const { userId, bookingId } = event.detail;
  logger.appendKeys({ bookingId, detailType: event['detail-type'] });

  if (userId.startsWith(UserPrefix.LOADTEST)) {
    logger.info('Skipping e-mail for load-test user');
    return;
  }
  const email = await lookupEmail(userId);
  if (!email) {
    logger.warn('No e-mail address for user; skipping');
    return;
  }

  const content = await buildEmail(event);
  try {
    await ses.send(
      new SendEmailCommand({
        FromEmailAddress: requireEnv('SES_FROM_EMAIL'),
        Destination: { ToAddresses: [email] },
        Content: {
          Simple: {
            Subject: { Data: content.subject },
            Body: { Text: { Data: content.text }, Html: { Data: content.html } },
          },
        },
      }),
    );
    logger.info('E-mail sent');
  } catch (err) {
    // Permanent: in the SES sandbox an unverified recipient is rejected. Retrying cannot
    // help, so log and drop instead of filling the DLQ.
    if (err instanceof Error && err.name === 'MessageRejected') {
      logger.warn('SES rejected the message (unverified address in sandbox?)', { error: err });
      return;
    }
    throw err;
  }
}
