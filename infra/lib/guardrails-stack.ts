import { CfnOutput, Stack, type StackProps } from 'aws-cdk-lib';
import { CfnBudget } from 'aws-cdk-lib/aws-budgets';
import { Topic } from 'aws-cdk-lib/aws-sns';
import { EmailSubscription } from 'aws-cdk-lib/aws-sns-subscriptions';
import type { Construct } from 'constructs';
import type { SurgeTixConfig } from './config';

export interface GuardrailsStackProps extends StackProps {
  config: SurgeTixConfig;
}

/**
 * Cost + alerting guardrails, deployed FIRST (Milestone 1).
 *  - Monthly cost budget ($10 by default) with e-mail alerts at 50/80/100 % actual and
 *    100 % forecast. It covers the WHOLE account on purpose: cost-allocation tags need
 *    activating in the billing console and take ~24 h, and an account-wide budget is the
 *    safer guard for a borrowed account.
 *  - SNS topic used by the CloudWatch alarms (MonitoringStack).
 * Tags (project/env/owner) are applied to every stack in bin/app.ts.
 */
export class GuardrailsStack extends Stack {
  public readonly alertTopic: Topic;

  constructor(scope: Construct, id: string, props: GuardrailsStackProps) {
    super(scope, id, props);
    const { config } = props;

    this.alertTopic = new Topic(this, 'AlertTopic', {
      displayName: `SurgeTix ${config.stage} alerts`,
      enforceSSL: true,
    });
    this.alertTopic.addSubscription(new EmailSubscription(config.alertEmail));

    const email = [{ subscriptionType: 'EMAIL', address: config.alertEmail }];
    const notification = (threshold: number, type: 'ACTUAL' | 'FORECASTED') => ({
      notification: {
        notificationType: type,
        comparisonOperator: 'GREATER_THAN',
        threshold,
        thresholdType: 'PERCENTAGE',
      },
      subscribers: email,
    });

    new CfnBudget(this, 'MonthlyBudget', {
      budget: {
        budgetName: `surgetix-${config.stage}-monthly`,
        budgetType: 'COST',
        timeUnit: 'MONTHLY',
        budgetLimit: { amount: config.budgetUsd, unit: 'USD' },
      },
      notificationsWithSubscribers: [
        notification(50, 'ACTUAL'),
        notification(80, 'ACTUAL'),
        notification(100, 'ACTUAL'),
        notification(100, 'FORECASTED'),
      ],
    });

    new CfnOutput(this, 'AlertTopicArn', { value: this.alertTopic.topicArn });
  }
}
