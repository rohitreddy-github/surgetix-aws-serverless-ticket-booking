import { GetObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { ticketS3BaseKey } from './tickets';
import type { TicketItem } from './types';

export interface TicketLinks {
  ticketId: string;
  ticketNumber: number;
  jsonUrl: string;
  qrUrl: string;
}

/**
 * Presigned GET URLs for a ticket's JSON + QR PNG. Note: a URL signed with Lambda's
 * temporary credentials stops working when those credentials expire, even if
 * `expiresInSeconds` is longer (documented in README "Known limitations").
 */
export async function presignTicketLinks(
  s3: S3Client,
  bucket: string,
  ticket: TicketItem,
  expiresInSeconds: number,
): Promise<TicketLinks> {
  const base = ticket.s3Key ?? ticketS3BaseKey(ticket.eventId, ticket.bookingId, ticket.ticketId);
  const sign = (key: string): Promise<string> =>
    getSignedUrl(s3, new GetObjectCommand({ Bucket: bucket, Key: key }), {
      expiresIn: expiresInSeconds,
    });
  const [jsonUrl, qrUrl] = await Promise.all([sign(`${base}.json`), sign(`${base}.png`)]);
  return { ticketId: ticket.ticketId, ticketNumber: ticket.ticketNumber, jsonUrl, qrUrl };
}
