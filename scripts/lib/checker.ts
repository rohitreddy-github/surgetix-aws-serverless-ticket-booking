/** Loads one event's data from AWS, evaluates the invariants and writes the reports. */
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, ScanCommand } from '@aws-sdk/lib-dynamodb';
import { GetQueueAttributesCommand, SQSClient } from '@aws-sdk/client-sqs';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BookingItem, EventItem, PaymentItem, TicketItem } from '@surgetix/shared';
import { evaluateInvariants, renderMarkdown, type InvariantReport } from './invariants';
import { readLoadTestStats } from './k6-summary';
import { REPO_ROOT, type DeployedOutputs } from './outputs';

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const sqs = new SQSClient({});

async function scanByEvent<T>(table: string, eventId: string): Promise<T[]> {
  const items: T[] = [];
  let startKey: Record<string, unknown> | undefined;
  do {
    const res = await ddb.send(
      new ScanCommand({
        TableName: table,
        FilterExpression: 'eventId = :e',
        ExpressionAttributeValues: { ':e': eventId },
        ExclusiveStartKey: startKey,
        ConsistentRead: true,
      }),
    );
    items.push(...((res.Items ?? []) as T[]));
    startKey = res.LastEvaluatedKey;
  } while (startKey);
  return items;
}

export async function queueDepth(url: string): Promise<number> {
  const res = await sqs.send(
    new GetQueueAttributesCommand({
      QueueUrl: url,
      AttributeNames: ['ApproximateNumberOfMessages', 'ApproximateNumberOfMessagesNotVisible'],
    }),
  );
  const a = res.Attributes ?? {};
  return (
    Number(a.ApproximateNumberOfMessages ?? 0) +
    Number(a.ApproximateNumberOfMessagesNotVisible ?? 0)
  );
}

/** Evaluates the invariants for one event and writes the reports. */
export async function runCheck(
  out: DeployedOutputs,
  eventId: string,
  k6SummaryPath?: string,
): Promise<{ report: InvariantReport; jsonPath: string; mdPath: string }> {
  const report = await evaluateEvent(out, eventId, k6SummaryPath);
  const generatedAt = new Date().toISOString();
  const stamp = generatedAt.replace(/[:.]/g, '-');
  mkdirSync(join(REPO_ROOT, 'reports'), { recursive: true });
  const jsonPath = join(REPO_ROOT, 'reports', `${stamp}-${eventId}.json`);
  const mdPath = join(REPO_ROOT, 'reports', `${stamp}-${eventId}.md`);
  writeFileSync(jsonPath, JSON.stringify({ generatedAt, ...report }, null, 2));
  writeFileSync(mdPath, renderMarkdown(report, generatedAt));
  return { report, jsonPath, mdPath };
}

/** Evaluates the invariants for one event without writing any files. */
export async function evaluateEvent(
  out: DeployedOutputs,
  eventId: string,
  k6SummaryPath?: string,
): Promise<InvariantReport> {
  const ev = await ddb.send(
    new GetCommand({ TableName: out.eventsTable, Key: { eventId }, ConsistentRead: true }),
  );
  if (!ev.Item) throw new Error(`Event ${eventId} not found in ${out.eventsTable}`);
  const [bookings, tickets, payments, bookingDlq, sagaFailures, consumersDlq] = await Promise.all([
    scanByEvent<BookingItem>(out.bookingsTable, eventId),
    scanByEvent<TicketItem>(out.ticketsTable, eventId),
    scanByEvent<PaymentItem>(out.paymentsTable, eventId),
    queueDepth(out.bookingDlqUrl),
    queueDepth(out.sagaFailuresQueueUrl),
    queueDepth(out.eventConsumersDlqUrl),
  ]);

  return evaluateInvariants({
    event: ev.Item as EventItem,
    bookings,
    tickets,
    payments,
    dlqCounts: {
      'booking-requests-dlq': bookingDlq,
      'saga-failures': sagaFailures,
      'event-consumers-dlq': consumersDlq,
    },
    loadTest: k6SummaryPath ? readLoadTestStats(k6SummaryPath) : undefined,
  });
}

export function printReport(report: InvariantReport): void {
  console.table(
    report.checks.map((c) => ({
      check: c.id,
      name: c.name,
      result: c.pass ? 'PASS' : 'FAIL',
      details: c.details,
    })),
  );
  console.table(Object.entries(report.stats).map(([metric, value]) => ({ metric, value })));
  console.log(`\nOverall: ${report.pass ? 'PASS' : 'FAIL'}`);
}
