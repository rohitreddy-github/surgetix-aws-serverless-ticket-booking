import { CfnOutput, Duration, Stack, type StackProps } from 'aws-cdk-lib';
import {
  OidcProviderNative,
  PolicyStatement,
  Role,
  WebIdentityPrincipal,
  type IOidcProvider,
} from 'aws-cdk-lib/aws-iam';
import type { Construct } from 'constructs';
import type { AuthStack } from './auth-stack';
import type { BookingStack } from './booking-stack';
import type { SurgeTixConfig } from './config';
import type { DataStack } from './data-stack';

const GITHUB_OIDC_HOST = 'token.actions.githubusercontent.com';

export interface CicdStackProps extends StackProps {
  config: SurgeTixConfig;
}

function githubPrincipal(provider: IOidcProvider, config: SurgeTixConfig): WebIdentityPrincipal {
  return new WebIdentityPrincipal(provider.oidcProviderArn, {
    StringEquals: {
      [`${GITHUB_OIDC_HOST}:aud`]: 'sts.amazonaws.com',
      // ONLY the main branch of this one repository may assume the role. With the immutable
      // subject format the prefix pins the owner and repo IDs, so a deleted-and-recreated
      // repo of the same name cannot assume it.
      [`${GITHUB_OIDC_HOST}:sub`]: `${config.githubSubjectPrefix ?? `repo:${config.githubRepo}`}:ref:refs/heads/${config.githubBranch}`,
    },
  });
}

/**
 * GitHub Actions -> AWS without stored keys (OIDC).
 * The deploy role may ONLY assume the CDK bootstrap roles (cdk-*); CloudFormation's
 * execution role does the actual work, exactly as with a local `cdk deploy`.
 */
export class CicdStack extends Stack {
  public readonly provider: IOidcProvider;
  public readonly deployRole: Role;

  constructor(scope: Construct, id: string, props: CicdStackProps) {
    super(scope, id, props);
    const { config } = props;

    this.provider = config.githubOidcProviderArn
      ? OidcProviderNative.fromOidcProviderArn(this, 'GitHubOidc', config.githubOidcProviderArn)
      : new OidcProviderNative(this, 'GitHubOidc', {
          url: `https://${GITHUB_OIDC_HOST}`,
          clientIds: ['sts.amazonaws.com'],
        });

    this.deployRole = new Role(this, 'GitHubDeployRole', {
      roleName: 'surgetix-github-deploy',
      description: `GitHub Actions deploy role for ${config.githubRepo}@${config.githubBranch}`,
      assumedBy: githubPrincipal(this.provider, config),
      maxSessionDuration: Duration.hours(1),
    });
    this.deployRole.addToPolicy(
      new PolicyStatement({
        actions: ['sts:AssumeRole', 'sts:TagSession'],
        resources: [`arn:${this.partition}:iam::${this.account}:role/cdk-*`],
      }),
    );

    new CfnOutput(this, 'DeployRoleArn', { value: this.deployRole.roleArn });
  }
}

export interface CiTestAccessStackProps extends StackProps {
  config: SurgeTixConfig;
  provider: IOidcProvider;
  data: DataStack;
  auth: AuthStack;
  booking: BookingStack;
}

/**
 * A SEPARATE least-privilege role for the integration tests in deploy.yml, so the deploy
 * role stays limited to the CDK bootstrap roles. Scoped to this stage's resources only.
 */
export class CiTestAccessStack extends Stack {
  constructor(scope: Construct, id: string, props: CiTestAccessStackProps) {
    super(scope, id, props);
    const { config, data, auth, booking } = props;

    const role = new Role(this, 'GitHubIntegrationTestRole', {
      roleName: `surgetix-github-int-tests-${config.stage}`,
      description: 'Runs npm run test:int from GitHub Actions',
      assumedBy: githubPrincipal(props.provider, config),
      maxSessionDuration: Duration.hours(1),
    });
    for (const table of [
      data.eventsTable,
      data.bookingsTable,
      data.ticketsTable,
      data.paymentsTable,
    ]) {
      table.grantReadWriteData(role);
    }
    data.ticketsBucket.grantRead(role);
    booking.holdSweeper.grantInvoke(role);
    for (const q of [
      booking.bookingQueue,
      booking.bookingDlq,
      booking.sagaFailuresQueue,
      booking.consumersDlq,
    ]) {
      q.grant(role, 'sqs:GetQueueAttributes');
    }
    role.addToPolicy(
      new PolicyStatement({
        actions: [
          'cognito-idp:AdminCreateUser',
          'cognito-idp:AdminSetUserPassword',
          'cognito-idp:AdminDeleteUser',
          'cognito-idp:AdminAddUserToGroup',
        ],
        resources: [auth.userPool.userPoolArn],
      }),
    );
    role.addToPolicy(
      new PolicyStatement({
        actions: ['cloudformation:DescribeStacks'],
        resources: [
          `arn:${this.partition}:cloudformation:${this.region}:${this.account}:stack/SurgeTix-${config.stage}-*/*`,
        ],
      }),
    );

    new CfnOutput(this, 'IntegrationTestRoleArn', { value: role.roleArn });
  }
}
