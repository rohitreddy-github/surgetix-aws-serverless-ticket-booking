import { CfnOutput, Duration, Stack, type StackProps } from 'aws-cdk-lib';
import type { UserPoolClient } from 'aws-cdk-lib/aws-cognito';
import { AccountRecovery, FeaturePlan, UserPool, UserPoolGroup } from 'aws-cdk-lib/aws-cognito';
import type { Construct } from 'constructs';
import { ADMIN_GROUP } from '@surgetix/shared/constants';
import type { SurgeTixConfig } from './config';
import { removalPolicyFor } from './stage';

export interface AuthStackProps extends StackProps {
  config: SurgeTixConfig;
}

/**
 * Cognito user pool: self sign-up, sign-in with username OR e-mail, 8+ char passwords,
 * and an "admins" group allowed to create events.
 *
 * userId in SurgeTix = the Cognito *username* (the `cognito:username` claim), not `sub`.
 * A readable, chosen id lets test and load-test users carry meaningful prefixes
 * ("loadtest-", "test-decline-") that the fake payment provider and notifier rely on (ADR-006).
 */
export class AuthStack extends Stack {
  public readonly userPool: UserPool;
  public readonly userPoolClient: UserPoolClient;

  constructor(scope: Construct, id: string, props: AuthStackProps) {
    super(scope, id, props);
    const { config } = props;

    this.userPool = new UserPool(this, 'UserPool', {
      userPoolName: `surgetix-${config.stage}-users`,
      featurePlan: FeaturePlan.LITE,
      selfSignUpEnabled: true,
      signInAliases: { username: true, email: true },
      signInCaseSensitive: false,
      autoVerify: { email: true },
      standardAttributes: { email: { required: true, mutable: true } },
      passwordPolicy: {
        minLength: 8,
        requireLowercase: true,
        requireUppercase: true,
        requireDigits: true,
        requireSymbols: false,
      },
      accountRecovery: AccountRecovery.EMAIL_ONLY,
      removalPolicy: removalPolicyFor(config),
    });

    this.userPoolClient = this.userPool.addClient('ApiClient', {
      userPoolClientName: `surgetix-${config.stage}-api`,
      generateSecret: false,
      // USER_PASSWORD_AUTH is used by the test/load-test scripts; SRP for real clients.
      authFlows: { userPassword: true, userSrp: true, adminUserPassword: true },
      idTokenValidity: Duration.hours(1),
      accessTokenValidity: Duration.hours(1),
      refreshTokenValidity: Duration.days(1),
      preventUserExistenceErrors: true,
    });

    new UserPoolGroup(this, 'AdminsGroup', {
      userPool: this.userPool,
      groupName: ADMIN_GROUP,
      description: 'May create events (POST /admin/events)',
    });

    new CfnOutput(this, 'UserPoolId', { value: this.userPool.userPoolId });
    new CfnOutput(this, 'UserPoolClientId', { value: this.userPoolClient.userPoolClientId });
  }
}
