import { CloudFormationClient, DescribeStacksCommand } from '@aws-sdk/client-cloudformation';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));

/** Everything scripts and tests need to find the deployed resources. */
export interface DeployedOutputs {
  apiUrl: string;
  userPoolId: string;
  userPoolClientId: string;
  eventsTable: string;
  bookingsTable: string;
  ticketsTable: string;
  paymentsTable: string;
  ticketsBucket: string;
  bookingQueueUrl: string;
  bookingDlqUrl: string;
  sagaFailuresQueueUrl: string;
  eventConsumersDlqUrl: string;
  stateMachineArn: string;
  eventBusName: string;
  holdSweeperFunctionName: string;
}

const KEY_MAP: Record<keyof DeployedOutputs, string> = {
  apiUrl: 'ApiUrl',
  userPoolId: 'UserPoolId',
  userPoolClientId: 'UserPoolClientId',
  eventsTable: 'EventsTableName',
  bookingsTable: 'BookingsTableName',
  ticketsTable: 'TicketsTableName',
  paymentsTable: 'PaymentsTableName',
  ticketsBucket: 'TicketsBucketName',
  bookingQueueUrl: 'BookingQueueUrl',
  bookingDlqUrl: 'BookingDlqUrl',
  sagaFailuresQueueUrl: 'SagaFailuresQueueUrl',
  eventConsumersDlqUrl: 'EventConsumersDlqUrl',
  stateMachineArn: 'StateMachineArn',
  eventBusName: 'EventBusName',
  holdSweeperFunctionName: 'HoldSweeperFunctionName',
};

export function mapOutputs(flat: Record<string, string>): DeployedOutputs {
  const missing: string[] = [];
  const out = {} as DeployedOutputs;
  for (const [key, cfnKey] of Object.entries(KEY_MAP) as [keyof DeployedOutputs, string][]) {
    const value = flat[cfnKey];
    if (!value) missing.push(cfnKey);
    else out[key] = value;
  }
  if (missing.length)
    throw new Error(`Missing stack outputs: ${missing.join(', ')}. Deploy first (npm run deploy).`);
  if (!out.apiUrl.endsWith('/')) out.apiUrl += '/';
  return out;
}

/**
 * Read outputs from cdk-outputs.json (written by `npm run deploy`), or fall back to
 * CloudFormation DescribeStacks (used in CI and when the file is missing).
 */
export async function loadOutputs(
  stage = process.env.SURGETIX_STAGE ?? 'dev',
): Promise<DeployedOutputs> {
  const file = join(REPO_ROOT, 'cdk-outputs.json');
  const flat: Record<string, string> = {};
  if (existsSync(file)) {
    const byStack = JSON.parse(readFileSync(file, 'utf8')) as Record<
      string,
      Record<string, string>
    >;
    for (const [stack, outputs] of Object.entries(byStack)) {
      if (stack.startsWith(`SurgeTix-${stage}-`)) Object.assign(flat, outputs);
    }
  }
  if (Object.keys(flat).length === 0) {
    const cfn = new CloudFormationClient({});
    for (const suffix of ['Auth', 'Data', 'Booking', 'Api']) {
      const res = await cfn.send(
        new DescribeStacksCommand({ StackName: `SurgeTix-${stage}-${suffix}` }),
      );
      for (const o of res.Stacks?.[0]?.Outputs ?? []) {
        if (o.OutputKey && o.OutputValue) flat[o.OutputKey] = o.OutputValue;
      }
    }
  }
  return mapOutputs(flat);
}
