import { Duration, Stack, type StackProps } from 'aws-cdk-lib';
import type { RestApi } from 'aws-cdk-lib/aws-apigateway';
import {
  Alarm,
  ComparisonOperator,
  Dashboard,
  GraphWidget,
  MathExpression,
  TreatMissingData,
  type IMetric,
} from 'aws-cdk-lib/aws-cloudwatch';
import { SnsAction } from 'aws-cdk-lib/aws-cloudwatch-actions';
import type { ITopic } from 'aws-cdk-lib/aws-sns';
import type { Construct } from 'constructs';
import type { BookingStack } from './booking-stack';
import type { SurgeTixConfig } from './config';
import type { DataStack } from './data-stack';
import type { ServiceFunction } from './constructs/service-function';

export interface MonitoringStackProps extends StackProps {
  config: SurgeTixConfig;
  alertTopic: ITopic;
  api: RestApi;
  apiFunctions: ServiceFunction[];
  booking: BookingStack;
  data: DataStack;
}

/**
 * Deliberately minimal (spec §11): ONE dashboard with 6 widgets and TWO alarms.
 * This is not an observability project.
 */
export class MonitoringStack extends Stack {
  constructor(scope: Construct, id: string, props: MonitoringStackProps) {
    super(scope, id, props);
    const { config, booking, data, api } = props;
    const period = Duration.minutes(1);
    const dlqs = [booking.bookingDlq, booking.sagaFailuresQueue, booking.consumersDlq];
    const tables = [data.eventsTable, data.bookingsTable, data.ticketsTable, data.paymentsTable];
    const lambdas = [...props.apiFunctions, ...booking.functions];

    const dashboard = new Dashboard(this, 'Dashboard', {
      dashboardName: `SurgeTix-${config.stage}`,
    });
    const widget = (title: string, left: IMetric[]) =>
      new GraphWidget({ title, left, width: 8, height: 6 });
    dashboard.addWidgets(
      widget('API 4xx / 5xx', [
        api.metricClientError({ period, statistic: 'Sum' }),
        api.metricServerError({ period, statistic: 'Sum' }),
      ]),
      widget('SQS booking queue depth', [
        booking.bookingQueue.metricApproximateNumberOfMessagesVisible({ period }),
        booking.bookingQueue.metricApproximateAgeOfOldestMessage({ period }),
      ]),
      widget('Saga executions', [
        booking.stateMachine.metricStarted({ period }),
        booking.stateMachine.metricSucceeded({ period }),
        booking.stateMachine.metricFailed({ period }),
      ]),
      widget(
        'Lambda errors',
        lambdas.map((fn) => fn.metricErrors({ period, label: fn.node.id })),
      ),
      widget(
        'DynamoDB throttles',
        tables.flatMap((t) => [
          t.metric('WriteThrottleEvents', {
            period,
            statistic: 'Sum',
            label: `${t.node.id} write`,
          }),
          t.metric('ReadThrottleEvents', { period, statistic: 'Sum', label: `${t.node.id} read` }),
        ]),
      ),
      widget(
        'DLQ sizes',
        dlqs.map((q) => q.metricApproximateNumberOfMessagesVisible({ period, label: q.node.id })),
      ),
    );

    const notify = new SnsAction(props.alertTopic);

    // Alarm 1: any message in ANY dead-letter queue.
    const dlqTotal = new MathExpression({
      label: 'Messages in all DLQs',
      expression: dlqs.map((_, i) => `d${i}`).join(' + '),
      usingMetrics: Object.fromEntries(
        dlqs.map((q, i) => [
          `d${i}`,
          q.metricApproximateNumberOfMessagesVisible({
            period: Duration.minutes(5),
            statistic: 'Maximum',
          }),
        ]),
      ),
      period: Duration.minutes(5),
    });
    new Alarm(this, 'DlqNotEmpty', {
      alarmName: `surgetix-${config.stage}-dlq-not-empty`,
      alarmDescription:
        'A message landed in a DLQ (booking-requests, saga-failures or event consumers).',
      metric: dlqTotal,
      threshold: 1,
      evaluationPeriods: 1,
      comparisonOperator: ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: TreatMissingData.NOT_BREACHING,
    }).addAlarmAction(notify);

    // Alarm 2: any failed saga execution (e.g. ConfirmFailedNeedsManualFix).
    new Alarm(this, 'SagaFailed', {
      alarmName: `surgetix-${config.stage}-saga-failed`,
      alarmDescription: 'A BookingSaga execution failed.',
      metric: booking.stateMachine.metricFailed({ period: Duration.minutes(5), statistic: 'Sum' }),
      threshold: 1,
      evaluationPeriods: 1,
      comparisonOperator: ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: TreatMissingData.NOT_BREACHING,
    }).addAlarmAction(notify);
  }
}
