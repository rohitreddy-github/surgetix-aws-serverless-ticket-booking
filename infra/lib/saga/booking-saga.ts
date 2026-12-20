import { Duration, type RemovalPolicy } from 'aws-cdk-lib';
import type { IEventBus } from 'aws-cdk-lib/aws-events';
import type { IFunction } from 'aws-cdk-lib/aws-lambda';
import { LogGroup, RetentionDays } from 'aws-cdk-lib/aws-logs';
import type { IQueue } from 'aws-cdk-lib/aws-sqs';
import type { ITable } from 'aws-cdk-lib/aws-dynamodb';
import { PolicyStatement } from 'aws-cdk-lib/aws-iam';
import * as sfn from 'aws-cdk-lib/aws-stepfunctions';
import * as tasks from 'aws-cdk-lib/aws-stepfunctions-tasks';
import { Construct } from 'constructs';
import { DetailType, EVENT_SOURCE, PRICE_PER_TICKET_CENTS } from '@surgetix/shared/constants';

export interface BookingSagaProps {
  stage: string;
  eventsTable: ITable;
  bookingsTable: ITable;
  ticketsTable: ITable;
  fakePayment: IFunction;
  reserveFailureInspector: IFunction;
  bus: IEventBus;
  sagaFailuresQueue: IQueue;
  holdMinutes: number;
  /** How many times ReserveTickets may be attempted when it loses a transaction conflict. */
  reserveMaxAttempts: number;
  removalPolicy: RemovalPolicy;
}

/** DynamoDB attribute-value helpers for SDK integrations (numbers are sent as strings). */
const S = (v: string) => ({ S: v });
const N = (v: string) => ({ N: v });
const jsonata = (expr: string): string => `{% ${expr} %}`;

/**
 * Normalize whatever EventBridge Pipes hands us into the booking request.
 * Pipes may deliver a single record or a one-element array, and the SQS body may be a
 * JSON string or an already-parsed object; we accept all of these shapes.
 */
export const NORMALIZE_INPUT_EXPR = `(
  $first := $type($states.input) = 'array' ? $states.input[0] : $states.input;
  $msg := $exists($first.body)
    ? ($type($first.body) = 'string' ? $parse($first.body) : $first.body)
    : $first;
  {
    'bookingId': $msg.bookingId,
    'eventId': $msg.eventId,
    'userId': $msg.userId,
    'quantity': $number($msg.quantity)
  }
)`;

/** ticketIds = [bookingId#1 .. bookingId#quantity]. $append([], ...) forces an array for quantity 1. */
export const TICKET_IDS_EXPR = `$append([], $map([1..$req.quantity], function($n) { $req.bookingId & '#' & $string($n) }))`;

/** Backoff before retrying a conflicted reservation: 1..2^attempt seconds (full jitter), capped at 8. */
export const RESERVE_BACKOFF_SECONDS_EXPR = `$min([8, 1 + $floor($random() * $power(2, $reserveAttempts))])`;

/** Map a payment error name to the failure reason stored on the booking. */
export const PAYMENT_FAILURE_REASON_EXPR = `(
  $e := $states.errorOutput.Error;
  $e = 'PaymentDeclined' ? 'PAYMENT_DECLINED' : ($e = 'PaymentProviderTimeout' ? 'PAYMENT_TIMEOUT' : 'PAYMENT_ERROR')
)`;

/**
 * ConfirmBooking's TransactItems: move the hold to sold, confirm the booking and create one
 * ticket per seat, ALL IN ONE TRANSACTION, so "CONFIRMED <=> has `quantity` tickets" (I2)
 * can never be half-true.
 */
export function confirmItemsExpr(events: string, bookings: string, tickets: string): string {
  return `$append(
  [
    {
      'Update': {
        'TableName': '${events}',
        'Key': { 'eventId': { 'S': $req.eventId } },
        'UpdateExpression': 'SET heldCount = heldCount - :q, soldCount = soldCount + :q',
        'ConditionExpression': 'heldCount >= :q',
        'ExpressionAttributeValues': { ':q': { 'N': $string($req.quantity) } }
      }
    },
    {
      'Update': {
        'TableName': '${bookings}',
        'Key': { 'bookingId': { 'S': $req.bookingId } },
        'UpdateExpression': 'SET #s = :confirmed, ticketIds = :ids, updatedAt = :now REMOVE holdExpiresAt',
        'ConditionExpression': '#s = :paid',
        'ExpressionAttributeNames': { '#s': 'status' },
        'ExpressionAttributeValues': {
          ':confirmed': { 'S': 'CONFIRMED' },
          ':paid': { 'S': 'PAID' },
          ':ids': { 'L': $append([], $map($ticketIds, function($t) { { 'S': $t } })) },
          ':now': { 'S': $now() }
        }
      }
    }
  ],
  $map($ticketIds, function($t, $i) {
    {
      'Put': {
        'TableName': '${tickets}',
        'Item': {
          'ticketId': { 'S': $t },
          'bookingId': { 'S': $req.bookingId },
          'eventId': { 'S': $req.eventId },
          'userId': { 'S': $req.userId },
          'ticketNumber': { 'N': $string($i + 1) },
          'issuedAt': { 'S': $now() }
        },
        'ConditionExpression': 'attribute_not_exists(ticketId)'
      }
    }
  })
)`;
}

/**
 * The BookingSaga (Standard workflow): Reserve -> Pay -> MarkPaid -> Confirm -> Publish,
 * with compensation (void payment + release tickets) on failure. DynamoDB steps use
 * DIRECT SDK integrations (no Lambda); only the fake payment provider and the small
 * reserve-failure inspector are Lambdas. Written in JSONata with workflow variables:
 *   $req           the booking request { bookingId, eventId, userId, quantity }
 *   $reserveAttempts, $inspection, $paymentId, $ticketIds, $failureReason
 */
export class BookingSaga extends Construct {
  public readonly stateMachine: sfn.StateMachine;

  constructor(scope: Construct, id: string, props: BookingSagaProps) {
    super(scope, id);
    const { eventsTable, bookingsTable, ticketsTable, bus } = props;
    const holdMs = props.holdMinutes * 60_000;
    const q = jsonata('$string($req.quantity)');
    const bookingKey = { bookingId: S(jsonata('$req.bookingId')) };
    const eventKey = { eventId: S(jsonata('$req.eventId')) };
    const statusName = { '#s': 'status' };
    const now = S(jsonata('$now()'));
    const retryAll = (maxAttempts: number): sfn.RetryProps => ({
      errors: [sfn.Errors.ALL],
      maxAttempts,
      interval: Duration.seconds(1),
      backoffRate: 2,
      maxDelay: Duration.seconds(8),
      jitterStrategy: sfn.JitterType.FULL,
    });
    // Lambda throttling under a burst is transient: retry it instead of compensating.
    const retryLambdaThrottle: sfn.RetryProps = {
      errors: ['Lambda.TooManyRequestsException'],
      maxAttempts: 6,
      interval: Duration.seconds(1),
      backoffRate: 2,
      maxDelay: Duration.seconds(10),
      jitterStrategy: sfn.JitterType.FULL,
    };
    // Put a retrier with MaxAttempts 0 FIRST so a specific error skips the States.ALL retrier.
    const noRetry = (error: string): sfn.RetryProps => ({ errors: [error], maxAttempts: 0 });

    // ---------- Terminal states ----------
    const bookingConfirmed = new sfn.Succeed(this, 'BookingConfirmed');
    const bookingFailedHandled = new sfn.Succeed(this, 'BookingFailedHandled', {
      comment: 'A rejection or a compensated failure is a valid outcome, not a workflow failure.',
    });
    const alreadyHandled = new sfn.Succeed(this, 'AlreadyHandled', {
      comment: 'Duplicate or late execution: the booking was already moved past PENDING.',
    });
    const confirmFailed = new sfn.Fail(this, 'ConfirmFailedNeedsManualFix', {
      error: 'ConfirmFailed',
      cause: 'Booking is PAID but could not be confirmed; details in the saga-failures queue.',
    });
    const compensationFailed = new sfn.Fail(this, 'CompensationFailedNeedsManualFix', {
      error: 'CompensationFailed',
      cause: 'A refund/void could not be completed; details in the saga-failures queue.',
    });
    const inspectionFailed = new sfn.Fail(this, 'ReserveInspectionFailed', {
      error: 'ReserveInspectionFailed',
      cause:
        'Could not inspect a failed reservation. The booking stays PENDING and the sweeper expires it.',
    });

    const failureMessage = (stage: string) =>
      sfn.TaskInput.fromObject({
        stage,
        bookingId: jsonata('$req.bookingId'),
        eventId: jsonata('$req.eventId'),
        userId: jsonata('$req.userId'),
        quantity: jsonata('$req.quantity'),
        executionArn: jsonata('$states.context.Execution.Id'),
        error: jsonata('$states.input'),
      });
    const recordConfirmFailure = tasks.SqsSendMessage.jsonata(this, 'RecordConfirmFailure', {
      queue: props.sagaFailuresQueue,
      messageBody: failureMessage('CONFIRM'),
    });
    recordConfirmFailure.addRetry(retryAll(3)).next(confirmFailed);
    const recordCompensationFailure = tasks.SqsSendMessage.jsonata(
      this,
      'RecordCompensationFailure',
      {
        queue: props.sagaFailuresQueue,
        messageBody: failureMessage('COMPENSATION'),
      },
    );
    recordCompensationFailure.addRetry(retryAll(3)).next(compensationFailed);

    // ---------- Publishing ----------
    const publishFailed = tasks.EventBridgePutEvents.jsonata(this, 'PublishFailed', {
      entries: [
        {
          eventBus: bus,
          source: EVENT_SOURCE,
          detailType: DetailType.BookingFailed,
          detail: sfn.TaskInput.fromObject({
            bookingId: jsonata('$req.bookingId'),
            eventId: jsonata('$req.eventId'),
            userId: jsonata('$req.userId'),
            quantity: jsonata('$req.quantity'),
            reason: jsonata('$failureReason'),
          }),
        },
      ],
    });
    // Losing a "booking failed" notification must not fail the workflow: the booking is final.
    publishFailed.addRetry(retryAll(3));
    publishFailed.addCatch(bookingFailedHandled, { errors: [sfn.Errors.ALL] });
    publishFailed.next(bookingFailedHandled);

    const publishConfirmed = tasks.EventBridgePutEvents.jsonata(this, 'PublishConfirmed', {
      entries: [
        {
          eventBus: bus,
          source: EVENT_SOURCE,
          detailType: DetailType.BookingConfirmed,
          detail: sfn.TaskInput.fromObject({
            bookingId: jsonata('$req.bookingId'),
            eventId: jsonata('$req.eventId'),
            userId: jsonata('$req.userId'),
            quantity: jsonata('$req.quantity'),
            ticketIds: jsonata('$ticketIds'),
          }),
        },
      ],
    });
    publishConfirmed.addRetry(retryAll(5)).next(bookingConfirmed);

    // ---------- Compensation: void any payment, then release the held tickets ----------
    const releaseTickets = tasks.CallAwsService.jsonata(this, 'ReleaseTickets', {
      comment: 'Compensation: give the held tickets back and mark the booking FAILED_PAYMENT.',
      service: 'dynamodb',
      action: 'transactWriteItems',
      iamAction: 'dynamodb:UpdateItem',
      iamResources: [eventsTable.tableArn, bookingsTable.tableArn],
      parameters: {
        TransactItems: [
          {
            Update: {
              TableName: eventsTable.tableName,
              Key: eventKey,
              UpdateExpression:
                'SET heldCount = heldCount - :q, available = available + :q, soldOut = :false',
              ConditionExpression: 'heldCount >= :q',
              ExpressionAttributeValues: { ':q': N(q), ':false': { BOOL: false } },
            },
          },
          {
            Update: {
              TableName: bookingsTable.tableName,
              Key: bookingKey,
              UpdateExpression:
                'SET #s = :failed, failureReason = :r, updatedAt = :now REMOVE holdExpiresAt',
              ConditionExpression: '#s = :held',
              ExpressionAttributeNames: statusName,
              ExpressionAttributeValues: {
                ':failed': S('FAILED_PAYMENT'),
                ':held': S('HELD'),
                ':r': S(jsonata('$failureReason')),
                ':now': now,
              },
            },
          },
        ],
      },
    });
    // Conflicts on the hot event item are retried. If it still fails, the booking is no
    // longer HELD (the sweeper released it) or the sweeper WILL release it at hold expiry.
    releaseTickets.addRetry({ ...retryAll(4), errors: ['DynamoDb.TransactionCanceledException'] });
    releaseTickets.addRetry(retryAll(3));
    const releaseAlreadyDone = new sfn.Pass(this, 'ReleaseAlreadyDoneOrDeferred', {
      comment: 'Already released by the sweeper, or the sweeper releases it at hold expiry (I3).',
    });
    releaseTickets.addCatch(releaseAlreadyDone, { errors: [sfn.Errors.ALL] });
    releaseTickets.next(publishFailed);
    releaseAlreadyDone.next(publishFailed);

    const voidPayment = tasks.LambdaInvoke.jsonata(this, 'VoidPayment', {
      comment:
        'Refund-if-charged before releasing. A no-op after a decline, but it guarantees that an ambiguous failure (timeout, crash after charging) never keeps the money.',
      lambdaFunction: props.fakePayment,
      payload: sfn.TaskInput.fromObject({ action: 'refund', bookingId: jsonata('$req.bookingId') }),
    });
    voidPayment.addRetry(retryLambdaThrottle);
    voidPayment.addRetry(retryAll(3));
    voidPayment.addCatch(recordCompensationFailure, { errors: [sfn.Errors.ALL] });
    voidPayment.next(releaseTickets);

    // ---------- Edge case: paid, but the sweeper already expired the hold ----------
    const markRefunded = tasks.CallAwsService.jsonata(this, 'MarkRefunded', {
      service: 'dynamodb',
      action: 'updateItem',
      iamAction: 'dynamodb:UpdateItem',
      iamResources: [bookingsTable.tableArn],
      parameters: {
        TableName: bookingsTable.tableName,
        Key: bookingKey,
        UpdateExpression:
          'SET #s = :failed, failureReason = :r, paymentId = :pid, updatedAt = :now REMOVE holdExpiresAt',
        ConditionExpression: '#s = :expired',
        ExpressionAttributeNames: statusName,
        ExpressionAttributeValues: {
          ':failed': S('FAILED_PAYMENT'),
          ':expired': S('EXPIRED'),
          ':r': S('HOLD_EXPIRED_REFUNDED'),
          ':pid': S(jsonata('$paymentId')),
          ':now': now,
        },
      },
      assign: { failureReason: 'HOLD_EXPIRED_REFUNDED' },
    });
    markRefunded.addRetry(noRetry('DynamoDb.ConditionalCheckFailedException'));
    markRefunded.addRetry(retryAll(3));
    markRefunded.addCatch(recordCompensationFailure, { errors: [sfn.Errors.ALL] });
    markRefunded.next(publishFailed);

    const refundExpiredHold = tasks.LambdaInvoke.jsonata(this, 'RefundExpiredHold', {
      comment: 'Payment succeeded but the hold had expired (tickets already released): refund.',
      lambdaFunction: props.fakePayment,
      payload: sfn.TaskInput.fromObject({ action: 'refund', bookingId: jsonata('$req.bookingId') }),
    });
    refundExpiredHold.addRetry(retryLambdaThrottle);
    refundExpiredHold.addRetry(retryAll(3));
    refundExpiredHold.addCatch(recordCompensationFailure, { errors: [sfn.Errors.ALL] });
    refundExpiredHold.next(markRefunded);

    // ---------- Happy path ----------
    const confirmBooking = tasks.CallAwsService.jsonata(this, 'ConfirmBooking', {
      service: 'dynamodb',
      action: 'transactWriteItems',
      iamAction: 'dynamodb:UpdateItem',
      iamResources: [eventsTable.tableArn, bookingsTable.tableArn],
      additionalIamStatements: [
        new PolicyStatement({ actions: ['dynamodb:PutItem'], resources: [ticketsTable.tableArn] }),
      ],
      parameters: {
        TransactItems: jsonata(
          confirmItemsExpr(eventsTable.tableName, bookingsTable.tableName, ticketsTable.tableName),
        ),
      },
    });
    // A PAID booking must never be lost: retry hard (hot-item conflicts are expected), then
    // park it in the saga-failures DLQ (alarmed) for a manual fix.
    confirmBooking.addRetry(retryAll(10));
    confirmBooking.addCatch(recordConfirmFailure, { errors: [sfn.Errors.ALL] });
    confirmBooking.next(publishConfirmed);

    const markPaid = tasks.CallAwsService.jsonata(this, 'MarkPaid', {
      service: 'dynamodb',
      action: 'updateItem',
      iamAction: 'dynamodb:UpdateItem',
      iamResources: [bookingsTable.tableArn],
      parameters: {
        TableName: bookingsTable.tableName,
        Key: bookingKey,
        UpdateExpression: 'SET #s = :paid, paymentId = :pid, updatedAt = :now',
        ConditionExpression: '#s = :held',
        ExpressionAttributeNames: statusName,
        ExpressionAttributeValues: {
          ':paid': S('PAID'),
          ':held': S('HELD'),
          ':pid': S(jsonata('$paymentId')),
          ':now': now,
        },
      },
      assign: { ticketIds: jsonata(TICKET_IDS_EXPR) },
    });
    markPaid.addRetry(noRetry('DynamoDb.ConditionalCheckFailedException'));
    markPaid.addRetry(retryAll(3));
    markPaid.addCatch(refundExpiredHold, { errors: ['DynamoDb.ConditionalCheckFailedException'] });
    markPaid.addCatch(voidPayment, {
      errors: [sfn.Errors.ALL],
      assign: { failureReason: 'MARK_PAID_FAILED' },
    });
    markPaid.next(confirmBooking);

    const processPayment = tasks.LambdaInvoke.jsonata(this, 'ProcessPayment', {
      lambdaFunction: props.fakePayment,
      payload: sfn.TaskInput.fromObject({
        action: 'charge',
        bookingId: jsonata('$req.bookingId'),
        eventId: jsonata('$req.eventId'),
        userId: jsonata('$req.userId'),
        amount: jsonata(`$req.quantity * ${PRICE_PER_TICKET_CENTS}`),
      }),
      assign: { paymentId: jsonata('$states.result.Payload.paymentId') },
    });
    // Retry ONLY timeouts (and Lambda throttling). PaymentDeclined is never retried.
    processPayment.addRetry(retryLambdaThrottle);
    processPayment.addRetry({
      errors: ['PaymentProviderTimeout'],
      maxAttempts: 2,
      interval: Duration.seconds(1),
      backoffRate: 2,
    });
    processPayment.addCatch(voidPayment, {
      errors: [sfn.Errors.ALL],
      assign: { failureReason: jsonata(PAYMENT_FAILURE_REASON_EXPR) },
    });
    processPayment.next(markPaid);

    // ---------- Reservation (with conflict-aware retry loop) ----------
    const reserveTickets = tasks.CallAwsService.jsonata(this, 'ReserveTickets', {
      comment: 'Atomically hold tickets (available >= q) and move the booking PENDING -> HELD.',
      service: 'dynamodb',
      action: 'transactWriteItems',
      iamAction: 'dynamodb:UpdateItem',
      iamResources: [eventsTable.tableArn, bookingsTable.tableArn],
      parameters: {
        TransactItems: [
          {
            Update: {
              TableName: eventsTable.tableName,
              Key: eventKey,
              UpdateExpression: 'SET heldCount = heldCount + :q, available = available - :q',
              // The no-oversell guard (I1). DynamoDB conditions cannot add numbers, so we
              // keep `available` as its own counter (ADR-002).
              ConditionExpression: 'available >= :q',
              ExpressionAttributeValues: { ':q': N(q) },
            },
          },
          {
            Update: {
              TableName: bookingsTable.tableName,
              Key: bookingKey,
              UpdateExpression:
                'SET #s = :held, holdExpiresAt = :exp, updatedAt = :now, executionArn = :arn',
              ConditionExpression: '#s = :pending',
              ExpressionAttributeNames: statusName,
              ExpressionAttributeValues: {
                ':held': S('HELD'),
                ':pending': S('PENDING'),
                ':exp': S(jsonata(`$fromMillis($millis() + ${holdMs})`)),
                ':now': now,
                ':arn': S(jsonata('$states.context.Execution.Id')),
              },
            },
          },
        ],
      },
    });

    const inspectReserveFailure = tasks.LambdaInvoke.jsonata(this, 'InspectReserveFailure', {
      comment: 'Sold out? Duplicate run? Or just a transaction conflict worth retrying?',
      lambdaFunction: props.reserveFailureInspector,
      payload: sfn.TaskInput.fromObject({
        bookingId: jsonata('$req.bookingId'),
        eventId: jsonata('$req.eventId'),
        quantity: jsonata('$req.quantity'),
        attempt: jsonata('$reserveAttempts'),
        maxAttempts: props.reserveMaxAttempts,
      }),
      assign: {
        inspection: jsonata('$states.result.Payload'),
        failureReason: jsonata('$states.result.Payload.reason'),
      },
    });
    inspectReserveFailure.addRetry(retryLambdaThrottle);
    inspectReserveFailure.addRetry(retryAll(3));
    inspectReserveFailure.addCatch(inspectionFailed, { errors: [sfn.Errors.ALL] });

    const backoff = sfn.Wait.jsonata(this, 'BackoffBeforeRetry', {
      time: sfn.WaitTime.seconds(jsonata(RESERVE_BACKOFF_SECONDS_EXPR)),
      assign: { reserveAttempts: jsonata('$reserveAttempts + 1') },
    });
    backoff.next(reserveTickets);

    const reserveOutcome = sfn.Choice.jsonata(this, 'ReserveOutcome')
      .when(sfn.Condition.jsonata(jsonata(`$inspection.outcome = 'RETRY'`)), backoff)
      .when(sfn.Condition.jsonata(jsonata(`$inspection.outcome = 'NOOP'`)), alreadyHandled)
      // SOLD_OUT / INVALID / GAVE_UP: the inspector already wrote the final status.
      .otherwise(publishFailed);
    inspectReserveFailure.next(reserveOutcome);

    reserveTickets.addCatch(inspectReserveFailure, { errors: [sfn.Errors.ALL] });
    reserveTickets.next(processPayment);

    const normalize = sfn.Pass.jsonata(this, 'NormalizeInput', {
      assign: {
        req: jsonata(NORMALIZE_INPUT_EXPR),
        reserveAttempts: 0,
        failureReason: 'UNKNOWN',
      },
    });
    normalize.next(reserveTickets);

    const logGroup = new LogGroup(this, 'Logs', {
      retention: RetentionDays.THREE_DAYS,
      removalPolicy: props.removalPolicy,
    });
    this.stateMachine = new sfn.StateMachine(this, 'StateMachine', {
      stateMachineName: `surgetix-${props.stage}-booking-saga`,
      stateMachineType: sfn.StateMachineType.STANDARD,
      queryLanguage: sfn.QueryLanguage.JSONATA,
      definitionBody: sfn.DefinitionBody.fromChainable(normalize),
      timeout: Duration.minutes(5),
      tracingEnabled: true,
      // ERROR-level logging only (cost); execution history is still in the console.
      logs: { destination: logGroup, level: sfn.LogLevel.ERROR, includeExecutionData: false },
      removalPolicy: props.removalPolicy,
    });
  }
}
