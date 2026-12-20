import { PRICES } from '../prices';

export interface EstimateInput {
  totalRequests: number;
  capacity: number;
  duplicateRate?: number;
  avgQuantity?: number;
}

export interface EstimateLine {
  item: string;
  units: number;
  unitLabel: string;
  usd: number;
}

const BYTES_PER_GB = 1024 * 1024 * 1024;

/**
 * Rough UPPER-BOUND cost of one load-test run. Assumes the worst case for the expensive
 * part: every non-duplicate request is accepted and runs a full saga (in reality most are
 * rejected at the API by the sold-out fast path once tickets are gone).
 */
export function estimateCost(input: EstimateInput): { lines: EstimateLine[]; totalUsd: number } {
  const total = input.totalRequests;
  const dup = input.duplicateRate ?? 0.1;
  const avgQty = input.avgQuantity ?? 2.5;
  const sagas = Math.ceil(total * (1 - dup)); // worst case: every unique request reaches the saga
  const confirmedBookings = Math.min(sagas, Math.ceil(input.capacity / avgQty));
  const tickets = Math.min(input.capacity, Math.ceil(confirmedBookings * avgQty));

  const transitionsPerSaga = 12; // ~8 on the happy path, plus retries/compensation headroom
  const lambdaInvocations =
    total + // submitBooking
    sagas * 1.2 + // fakePayment (incl. timeouts/refunds) or the inspector
    confirmedBookings * 2 + // ticketGenerator + notifier
    sagas; // notifier for BookingFailed (returns early for load-test users)
  const gbSecondsPerInvocation = 0.25 * 0.4; // 256 MB for a generous 400 ms
  const writeUnits = total + sagas * 2 * 4 + tickets * 2; // booking put + transactional writes (2x) + tickets
  const readUnits = total * 1.5 + sagas * 2;
  const sqsRequests = sagas * 3; // send + receive + delete
  const events = sagas + confirmedBookings; // BookingConfirmed/Failed + TicketsIssued
  const logGb = (lambdaInvocations * 2048) / BYTES_PER_GB; // ~2 KB of logs per invocation

  const line = (item: string, units: number, unitLabel: string, usd: number): EstimateLine => ({
    item,
    units: Math.round(units * 1000) / 1000,
    unitLabel,
    usd,
  });
  const lines = [
    line(
      'API Gateway requests',
      total,
      'requests',
      (total / 1e6) * PRICES.apiGatewayRestPerMillion,
    ),
    line(
      'Lambda requests + duration',
      lambdaInvocations,
      'invocations',
      (lambdaInvocations / 1e6) * PRICES.lambdaRequestsPerMillion +
        lambdaInvocations * gbSecondsPerInvocation * PRICES.lambdaArmGbSecond,
    ),
    line(
      'Step Functions transitions',
      sagas * transitionsPerSaga,
      'transitions',
      ((sagas * transitionsPerSaga) / 1000) * PRICES.stepFunctionsStandardPerThousandTransitions,
    ),
    line(
      'DynamoDB writes + reads',
      writeUnits + readUnits,
      'request units',
      (writeUnits / 1e6) * PRICES.dynamoWriteRequestUnitPerMillion +
        (readUnits / 1e6) * PRICES.dynamoReadRequestUnitPerMillion,
    ),
    line(
      'SQS requests',
      sqsRequests,
      'requests',
      (sqsRequests / 1e6) * PRICES.sqsPerMillionRequests,
    ),
    line('EventBridge Pipes', sagas, 'requests', (sagas / 1e6) * PRICES.pipesPerMillionRequests),
    line(
      'EventBridge custom events',
      events,
      'events',
      (events / 1e6) * PRICES.eventBridgeCustomEventsPerMillion,
    ),
    line(
      'S3 PUTs (ticket JSON + QR)',
      tickets * 2,
      'PUTs',
      ((tickets * 2) / 1000) * PRICES.s3PutPerThousand,
    ),
    line('CloudWatch Logs ingestion', logGb, 'GB', logGb * PRICES.cloudWatchLogsIngestPerGb),
  ];
  const totalUsd = lines.reduce((sum, l) => sum + l.usd, 0);
  return { lines, totalUsd };
}
