import { CfnOutput, Duration, Stack, type StackProps } from 'aws-cdk-lib';
import { EventBus, Rule } from 'aws-cdk-lib/aws-events';
import { LambdaFunction } from 'aws-cdk-lib/aws-events-targets';
import { PolicyDocument, PolicyStatement, Role, ServicePrincipal } from 'aws-cdk-lib/aws-iam';
import { SqsDestination } from 'aws-cdk-lib/aws-lambda-destinations';
import { CfnPipe } from 'aws-cdk-lib/aws-pipes';
import { Schedule, ScheduleExpression } from 'aws-cdk-lib/aws-scheduler';
import { LambdaInvoke } from 'aws-cdk-lib/aws-scheduler-targets';
import { Queue, QueueEncryption } from 'aws-cdk-lib/aws-sqs';
import type { StateMachine } from 'aws-cdk-lib/aws-stepfunctions';
import type { Construct } from 'constructs';
import { DetailType, EVENT_SOURCE } from '@surgetix/shared/constants';
import type { AuthStack } from './auth-stack';
import type { SurgeTixConfig } from './config';
import { ServiceFunction } from './constructs/service-function';
import type { DataStack } from './data-stack';
import { BookingSaga } from './saga/booking-saga';
import { removalPolicyFor } from './stage';

export interface BookingStackProps extends StackProps {
  config: SurgeTixConfig;
  data: DataStack;
  auth: AuthStack;
}

/** How often ReserveTickets may run for one booking before giving up on contention. */
export const RESERVE_MAX_ATTEMPTS = 8;

/**
 * The asynchronous booking pipeline:
 *   SQS (waiting line) -> EventBridge Pipe -> Step Functions BookingSaga
 *   -> EventBridge bus -> ticketGenerator / notifier
 *   + EventBridge Scheduler -> holdSweeper every 5 minutes.
 */
export class BookingStack extends Stack {
  public readonly bookingQueue: Queue;
  public readonly bookingDlq: Queue;
  public readonly sagaFailuresQueue: Queue;
  public readonly consumersDlq: Queue;
  public readonly bus: EventBus;
  public readonly stateMachine: StateMachine;
  public readonly functions: ServiceFunction[];
  public readonly holdSweeper: ServiceFunction;

  constructor(scope: Construct, id: string, props: BookingStackProps) {
    super(scope, id, props);
    const { config, data, auth } = props;
    const removalPolicy = removalPolicyFor(config);
    const prefix = `surgetix-${config.stage}`;

    // ---------- Queues ----------
    const queueDefaults = {
      encryption: QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      removalPolicy,
    };
    this.bookingDlq = new Queue(this, 'BookingRequestsDlq', {
      ...queueDefaults,
      queueName: `${prefix}-booking-requests-dlq`,
      retentionPeriod: Duration.days(14),
    });
    this.bookingQueue = new Queue(this, 'BookingRequests', {
      ...queueDefaults,
      queueName: `${prefix}-booking-requests`,
      visibilityTimeout: Duration.seconds(60),
      retentionPeriod: Duration.days(1),
      deadLetterQueue: { queue: this.bookingDlq, maxReceiveCount: 3 },
    });
    this.sagaFailuresQueue = new Queue(this, 'SagaFailures', {
      ...queueDefaults,
      queueName: `${prefix}-saga-failures`,
      retentionPeriod: Duration.days(14),
    });
    this.consumersDlq = new Queue(this, 'EventConsumersDlq', {
      ...queueDefaults,
      queueName: `${prefix}-event-consumers-dlq`,
      retentionPeriod: Duration.days(14),
    });

    this.bus = new EventBus(this, 'Bus', { eventBusName: prefix });

    // ---------- Lambdas ----------
    const fakePayment = new ServiceFunction(this, 'FakePayment', {
      service: 'fake-payment',
      removalPolicy,
      timeout: Duration.seconds(30),
      environment: {
        PAYMENTS_TABLE: data.paymentsTable.tableName,
        FAILURE_RATE: String(config.payment.failureRate),
        TIMEOUT_RATE: String(config.payment.timeoutRate),
        MIN_LATENCY_MS: '100',
        MAX_LATENCY_MS: '800',
        ALLOW_TEST_OVERRIDES: String(config.allowTestOverrides),
      },
    });
    data.paymentsTable.grantReadWriteData(fakePayment);

    const inspector = new ServiceFunction(this, 'ReserveFailureInspector', {
      service: 'reserve-failure-inspector',
      removalPolicy,
      environment: {
        EVENTS_TABLE: data.eventsTable.tableName,
        BOOKINGS_TABLE: data.bookingsTable.tableName,
      },
    });
    data.eventsTable.grantReadWriteData(inspector);
    data.bookingsTable.grantReadWriteData(inspector);

    const ticketGenerator = new ServiceFunction(this, 'TicketGenerator', {
      service: 'ticket-generator',
      removalPolicy,
      memorySize: 512,
      timeout: Duration.seconds(30),
      environment: {
        EVENTS_TABLE: data.eventsTable.tableName,
        TICKETS_TABLE: data.ticketsTable.tableName,
        TICKETS_BUCKET: data.ticketsBucket.bucketName,
        EVENT_BUS_NAME: this.bus.eventBusName,
      },
    });
    data.eventsTable.grantReadData(ticketGenerator);
    data.ticketsTable.grantReadWriteData(ticketGenerator);
    data.ticketsBucket.grantPut(ticketGenerator);
    this.bus.grantPutEventsTo(ticketGenerator);

    const notifier = new ServiceFunction(this, 'Notifier', {
      service: 'notifier',
      removalPolicy,
      timeout: Duration.seconds(30),
      environment: {
        USER_POOL_ID: auth.userPool.userPoolId,
        TICKETS_BUCKET: data.ticketsBucket.bucketName,
        SES_FROM_EMAIL: config.sesFromEmail,
      },
    });
    data.ticketsBucket.grantRead(notifier);
    notifier.addToRolePolicy(
      new PolicyStatement({
        actions: ['cognito-idp:AdminGetUser'],
        resources: [auth.userPool.userPoolArn],
      }),
    );
    notifier.addToRolePolicy(
      new PolicyStatement({
        actions: ['ses:SendEmail'],
        // SES authorizes against the sender identity AND the recipient identity in the
        // sandbox, so recipients cannot be enumerated: identity/* is required (documented).
        resources: [`arn:${this.partition}:ses:${this.region}:${this.account}:identity/*`],
        conditions: { StringEquals: { 'ses:FromAddress': config.sesFromEmail } },
      }),
    );

    this.holdSweeper = new ServiceFunction(this, 'HoldSweeper', {
      service: 'hold-sweeper',
      removalPolicy,
      timeout: Duration.minutes(5),
      environment: {
        EVENTS_TABLE: data.eventsTable.tableName,
        BOOKINGS_TABLE: data.bookingsTable.tableName,
        EVENT_BUS_NAME: this.bus.eventBusName,
      },
    });
    data.eventsTable.grantReadWriteData(this.holdSweeper);
    data.bookingsTable.grantReadWriteData(this.holdSweeper);
    this.bus.grantPutEventsTo(this.holdSweeper);

    // Event consumers are invoked asynchronously: 2 retries, then the consumers DLQ.
    for (const fn of [ticketGenerator, notifier]) {
      fn.configureAsyncInvoke({
        retryAttempts: 2,
        maxEventAge: Duration.hours(1),
        onFailure: new SqsDestination(this.consumersDlq),
      });
    }

    // ---------- Saga ----------
    const saga = new BookingSaga(this, 'BookingSaga', {
      stage: config.stage,
      eventsTable: data.eventsTable,
      bookingsTable: data.bookingsTable,
      ticketsTable: data.ticketsTable,
      fakePayment,
      reserveFailureInspector: inspector,
      bus: this.bus,
      sagaFailuresQueue: this.sagaFailuresQueue,
      holdMinutes: config.holdMinutes,
      reserveMaxAttempts: RESERVE_MAX_ATTEMPTS,
      removalPolicy,
    });
    this.stateMachine = saga.stateMachine;

    // ---------- SQS -> Pipe -> Step Functions ----------
    // FIRE_AND_FORGET = async StartExecution. Batch size 1 = one booking per execution
    // (Pipes starts one execution per batch). Pipes cannot set the execution name, so
    // workflow-level idempotency comes from the conditional PENDING -> HELD step (ADR-005).
    const pipeRole = new Role(this, 'PipeRole', {
      assumedBy: new ServicePrincipal('pipes.amazonaws.com'),
      inlinePolicies: {
        pipe: new PolicyDocument({
          statements: [
            new PolicyStatement({
              actions: ['sqs:ReceiveMessage', 'sqs:DeleteMessage', 'sqs:GetQueueAttributes'],
              resources: [this.bookingQueue.queueArn],
            }),
            new PolicyStatement({
              actions: ['states:StartExecution'],
              resources: [this.stateMachine.stateMachineArn],
            }),
          ],
        }),
      },
    });
    const pipe = new CfnPipe(this, 'BookingPipe', {
      name: `${prefix}-booking-pipe`,
      roleArn: pipeRole.roleArn,
      source: this.bookingQueue.queueArn,
      sourceParameters: { sqsQueueParameters: { batchSize: config.pipeBatchSize } },
      target: this.stateMachine.stateMachineArn,
      targetParameters: {
        stepFunctionStateMachineParameters: { invocationType: 'FIRE_AND_FORGET' },
        // No inputTemplate: '<$.body>' rendered the parsed body with UNQUOTED keys, which
        // StartExecution rejects (InvalidExecutionInput). The raw batch, a one-element array
        // of SQS records with a JSON-string body, is parsed by the saga's NormalizeInput.
      },
    });
    pipe.node.addDependency(pipeRole);

    // ---------- EventBridge rules ----------
    const ruleFor = (id: string, detailType: DetailType, target: ServiceFunction) =>
      new Rule(this, id, {
        eventBus: this.bus,
        eventPattern: { source: [EVENT_SOURCE], detailType: [detailType] },
        targets: [
          new LambdaFunction(target, {
            retryAttempts: 2,
            maxEventAge: Duration.hours(1),
            deadLetterQueue: this.consumersDlq,
          }),
        ],
      });
    ruleFor('BookingConfirmedRule', DetailType.BookingConfirmed, ticketGenerator);
    ruleFor('TicketsIssuedRule', DetailType.TicketsIssued, notifier);
    ruleFor('BookingFailedRule', DetailType.BookingFailed, notifier);

    // ---------- Scheduler: hold sweeper every 5 minutes ----------
    new Schedule(this, 'HoldSweeperSchedule', {
      description: 'Release expired ticket holds (invariant I3 safety net)',
      schedule: ScheduleExpression.rate(Duration.minutes(5)),
      target: new LambdaInvoke(this.holdSweeper, { retryAttempts: 2 }),
    });

    this.functions = [fakePayment, inspector, ticketGenerator, notifier, this.holdSweeper];

    new CfnOutput(this, 'BookingQueueUrl', { value: this.bookingQueue.queueUrl });
    new CfnOutput(this, 'BookingDlqUrl', { value: this.bookingDlq.queueUrl });
    new CfnOutput(this, 'SagaFailuresQueueUrl', { value: this.sagaFailuresQueue.queueUrl });
    new CfnOutput(this, 'EventConsumersDlqUrl', { value: this.consumersDlq.queueUrl });
    new CfnOutput(this, 'StateMachineArn', { value: this.stateMachine.stateMachineArn });
    new CfnOutput(this, 'EventBusName', { value: this.bus.eventBusName });
    new CfnOutput(this, 'HoldSweeperFunctionName', { value: this.holdSweeper.functionName });
  }
}
