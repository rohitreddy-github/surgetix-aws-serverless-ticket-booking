/**
 * npm run quotas
 *
 * Prints the account's real limits that matter for a flash sale in ap-south-1, so the
 * README records measured values instead of assumptions (spec §8.2):
 *   - Step Functions StartExecution rate/burst (Pipes retries when throttled)
 *   - Lambda concurrent executions (new accounts can be as low as 10!)
 *   - API Gateway account throttle
 * Read-only: it only calls List/Get APIs.
 */
import {
  ListServiceQuotasCommand,
  ServiceQuotasClient,
  type ServiceQuota,
} from '@aws-sdk/client-service-quotas';
import { GetAccountSettingsCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { applyAwsProfile } from './lib/aws-env';

applyAwsProfile();
const quotas = new ServiceQuotasClient({});

async function list(serviceCode: string): Promise<ServiceQuota[]> {
  const all: ServiceQuota[] = [];
  let NextToken: string | undefined;
  do {
    const res = await quotas.send(
      new ListServiceQuotasCommand({ ServiceCode: serviceCode, NextToken }),
    );
    all.push(...(res.Quotas ?? []));
    NextToken = res.NextToken;
  } while (NextToken);
  return all;
}

const show = (qs: ServiceQuota[], pattern: RegExp) =>
  qs
    .filter((q) => pattern.test(q.QuotaName ?? ''))
    .map((q) => ({ quota: q.QuotaName, value: q.Value, unit: q.Unit, adjustable: q.Adjustable }));

console.log(`Region: ${process.env.AWS_REGION}\n`);
console.log('Step Functions (StartExecution matters for the Pipe -> saga hand-off):');
console.table(show(await list('states'), /StartExecution|state transition/i));
console.log('API Gateway:');
console.table(show(await list('apigateway'), /throttle/i));

const lambda = await new LambdaClient({}).send(new GetAccountSettingsCommand({}));
console.log('Lambda account settings:');
console.table([
  {
    concurrentExecutions: lambda.AccountLimit?.ConcurrentExecutions,
    unreservedConcurrentExecutions: lambda.AccountLimit?.UnreservedConcurrentExecutions,
  },
]);
if ((lambda.AccountLimit?.ConcurrentExecutions ?? 1000) < 100) {
  console.log(
    '\nWARNING: Lambda concurrency is very low. Request an increase (Service Quotas -> AWS Lambda ->\n' +
      'Concurrent executions) before the 10,000-request load test, or expect throttling.',
  );
}
console.log('\nRecord the StartExecution values in README.md ("Measured account limits").');
