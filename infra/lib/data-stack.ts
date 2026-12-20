import { CfnOutput, Duration, Stack, type StackProps } from 'aws-cdk-lib';
import { AttributeType, BillingMode, ProjectionType, Table } from 'aws-cdk-lib/aws-dynamodb';
import { BlockPublicAccess, Bucket, BucketEncryption } from 'aws-cdk-lib/aws-s3';
import type { Construct } from 'constructs';
import type { SurgeTixConfig } from './config';
import { isProd, removalPolicyFor } from './stage';

export interface DataStackProps extends StackProps {
  config: SurgeTixConfig;
}

/**
 * Data layer.
 *
 * WHY THREE (FOUR) TABLES AND NOT SINGLE-TABLE DESIGN: clarity. Each table holds one kind
 * of thing (events/inventory, bookings, tickets, and the fake provider's payments), so the
 * invariants are easy to read and to check. The access patterns are few and simple, so
 * single-table design would add cleverness without saving anything meaningful (ADR-003).
 */
export class DataStack extends Stack {
  public readonly eventsTable: Table;
  public readonly bookingsTable: Table;
  public readonly ticketsTable: Table;
  public readonly paymentsTable: Table;
  public readonly ticketsBucket: Bucket;

  constructor(scope: Construct, id: string, props: DataStackProps) {
    super(scope, id, props);
    const { config } = props;
    const removalPolicy = removalPolicyFor(config);
    const common = {
      billingMode: BillingMode.PAY_PER_REQUEST,
      removalPolicy,
      // PITR costs money: off in dev, on in prod (spec §9).
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: isProd(config) },
    };

    // Events: one item per event holding the inventory counters (ADR-002).
    this.eventsTable = new Table(this, 'Events', {
      ...common,
      partitionKey: { name: 'eventId', type: AttributeType.STRING },
    });

    this.bookingsTable = new Table(this, 'Bookings', {
      ...common,
      partitionKey: { name: 'bookingId', type: AttributeType.STRING },
    });
    this.bookingsTable.addGlobalSecondaryIndex({
      indexName: 'byUser',
      partitionKey: { name: 'userId', type: AttributeType.STRING },
      sortKey: { name: 'createdAt', type: AttributeType.STRING },
      projectionType: ProjectionType.ALL,
    });
    // Sparse index: only bookings that still have holdExpiresAt (PENDING/HELD/PAID) appear.
    this.bookingsTable.addGlobalSecondaryIndex({
      indexName: 'byStatusHoldExpiry',
      partitionKey: { name: 'status', type: AttributeType.STRING },
      sortKey: { name: 'holdExpiresAt', type: AttributeType.STRING },
      projectionType: ProjectionType.ALL,
    });

    this.ticketsTable = new Table(this, 'Tickets', {
      ...common,
      partitionKey: { name: 'ticketId', type: AttributeType.STRING },
    });
    this.ticketsTable.addGlobalSecondaryIndex({
      indexName: 'byBooking',
      partitionKey: { name: 'bookingId', type: AttributeType.STRING },
      projectionType: ProjectionType.ALL,
    });

    // Owned by the simulated payment provider (fake-payment): bookingId -> paymentId.
    this.paymentsTable = new Table(this, 'Payments', {
      ...common,
      partitionKey: { name: 'bookingId', type: AttributeType.STRING },
    });

    this.ticketsBucket = new Bucket(this, 'TicketsBucket', {
      blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
      encryption: BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      lifecycleRules: [{ id: 'expire-tickets', prefix: 'tickets/', expiration: Duration.days(30) }],
      removalPolicy,
      autoDeleteObjects: !isProd(config),
    });

    new CfnOutput(this, 'EventsTableName', { value: this.eventsTable.tableName });
    new CfnOutput(this, 'BookingsTableName', { value: this.bookingsTable.tableName });
    new CfnOutput(this, 'TicketsTableName', { value: this.ticketsTable.tableName });
    new CfnOutput(this, 'PaymentsTableName', { value: this.paymentsTable.tableName });
    new CfnOutput(this, 'TicketsBucketName', { value: this.ticketsBucket.bucketName });
  }
}
