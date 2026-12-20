/**
 * npm run verify:destroyed [-- --delete-log-groups]
 *
 * After `npm run destroy`, proves nothing billable is left (spec §3.6):
 *   1. no SurgeTix CloudFormation stacks remain
 *   2. no resources tagged project=surgetix remain (Resource Groups Tagging API)
 *   3. no leftover Lambda log groups named after our stacks (e.g. the CDK custom-resource
 *      provider's auto-created group); --delete-log-groups removes them
 * The CDK bootstrap stack (CDKToolkit) is shared tooling and only reported.
 * Exit code 1 if anything is left.
 */
import {
  CloudFormationClient,
  ListStacksCommand,
  type StackSummary,
} from '@aws-sdk/client-cloudformation';
import {
  CloudWatchLogsClient,
  DeleteLogGroupCommand,
  DescribeLogGroupsCommand,
} from '@aws-sdk/client-cloudwatch-logs';
import {
  GetResourcesCommand,
  ResourceGroupsTaggingAPIClient,
} from '@aws-sdk/client-resource-groups-tagging-api';
import { parseArgs } from './lib/args';
import { applyAwsProfile } from './lib/aws-env';

applyAwsProfile();
const args = parseArgs();
const cfn = new CloudFormationClient({});
const tagging = new ResourceGroupsTaggingAPIClient({});
const logs = new CloudWatchLogsClient({});

async function liveStacks(): Promise<StackSummary[]> {
  const stacks: StackSummary[] = [];
  let NextToken: string | undefined;
  do {
    const res = await cfn.send(new ListStacksCommand({ NextToken }));
    stacks.push(...(res.StackSummaries ?? []).filter((s) => s.StackStatus !== 'DELETE_COMPLETE'));
    NextToken = res.NextToken;
  } while (NextToken);
  return stacks;
}

async function taggedResources(): Promise<string[]> {
  const arns: string[] = [];
  let PaginationToken: string | undefined;
  do {
    const res = await tagging.send(
      new GetResourcesCommand({
        TagFilters: [{ Key: 'project', Values: ['surgetix'] }],
        PaginationToken,
      }),
    );
    arns.push(...(res.ResourceTagMappingList ?? []).map((r) => r.ResourceARN ?? '?'));
    PaginationToken = res.PaginationToken || undefined;
  } while (PaginationToken);
  return arns;
}

async function leftoverLogGroups(): Promise<string[]> {
  const names: string[] = [];
  for (const prefix of ['/aws/lambda/SurgeTix-', '/aws/vendedlogs/states/SurgeTix-']) {
    let nextToken: string | undefined;
    do {
      const res = await logs.send(
        new DescribeLogGroupsCommand({ logGroupNamePrefix: prefix, nextToken }),
      );
      names.push(...(res.logGroups ?? []).map((g) => g.logGroupName ?? '?'));
      nextToken = res.nextToken;
    } while (nextToken);
  }
  return names;
}

const stacks = await liveStacks();
const ours = stacks.filter((s) => s.StackName?.startsWith('SurgeTix-'));
const bootstrap = stacks.find((s) => s.StackName === 'CDKToolkit');
const tagged = await taggedResources();
let logGroups = await leftoverLogGroups();

if (args.has('delete-log-groups') && logGroups.length > 0) {
  for (const name of logGroups) {
    await logs.send(new DeleteLogGroupCommand({ logGroupName: name }));
    console.log(`Deleted log group ${name}`);
  }
  logGroups = await leftoverLogGroups();
}

console.log(`\nRegion: ${process.env.AWS_REGION}`);
console.log(`SurgeTix stacks remaining:     ${ours.length}`);
for (const s of ours) console.log(`  - ${s.StackName} (${s.StackStatus})`);
console.log(`Resources tagged project=surgetix: ${tagged.length}`);
for (const arn of tagged) console.log(`  - ${arn}`);
console.log(`Leftover SurgeTix log groups:  ${logGroups.length}`);
for (const n of logGroups) console.log(`  - ${n}   (re-run with -- --delete-log-groups)`);
if (bootstrap) {
  console.log(
    `\nInfo: the CDK bootstrap stack "CDKToolkit" exists (shared tooling, holds a small asset bucket).\n` +
      `      Remove it only if nothing else in this account uses CDK.`,
  );
}
if (tagged.length > 0 && ours.length === 0) {
  console.log(
    '\nNote: the tagging API can list just-deleted resources for a while; re-run in a few minutes.',
  );
}

const clean = ours.length === 0 && tagged.length === 0 && logGroups.length === 0;
console.log(
  `\n${clean ? 'CLEAN: nothing billable from SurgeTix remains.' : 'NOT CLEAN: see above.'}`,
);
process.exit(clean ? 0 : 1);
