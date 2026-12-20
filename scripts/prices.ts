/**
 * AWS on-demand prices for ap-south-1 (Mumbai), USD. Used ONLY for the rough cost
 * estimate printed before a load test (npm run estimate).
 *
 * VERIFY ON THE AWS PRICING PAGE; last checked: NOT YET VERIFIED (values entered from
 * memory on 2026-12-20 while building offline - check each one at
 * https://aws.amazon.com/pricing/ and update PRICES_LAST_CHECKED before relying on it).
 *
 * Partially checked 2026-12-21 (public docs): API Gateway REST first tier $3.50/M applies to
 * Mumbai. Every other value is still from memory; Mumbai regional tables not confirmed.
 *
 * Free tier is deliberately ignored, so the estimate is an upper bound.
 */
export const PRICES_LAST_CHECKED = 'NOT YET VERIFIED (entered 2026-12-20)';

export const PRICES = {
  apiGatewayRestPerMillion: 3.5,
  lambdaRequestsPerMillion: 0.2,
  lambdaArmGbSecond: 0.0000133334,
  stepFunctionsStandardPerThousandTransitions: 0.025,
  dynamoWriteRequestUnitPerMillion: 0.7125,
  dynamoReadRequestUnitPerMillion: 0.1425,
  sqsPerMillionRequests: 0.4,
  eventBridgeCustomEventsPerMillion: 1.0,
  pipesPerMillionRequests: 0.4,
  s3PutPerThousand: 0.005,
  sesPerThousandEmails: 0.1,
  cloudWatchLogsIngestPerGb: 0.5,
  xrayTracesPerMillion: 5.0,
} as const;
