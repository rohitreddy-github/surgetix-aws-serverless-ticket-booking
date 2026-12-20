import { CfnOutput, Stack, type StackProps } from 'aws-cdk-lib';
import {
  AuthorizationType,
  CognitoUserPoolsAuthorizer,
  Cors,
  JsonSchemaType,
  LambdaIntegration,
  Model,
  RequestValidator,
  ResponseType,
  RestApi,
  type MethodOptions,
} from 'aws-cdk-lib/aws-apigateway';
import type { Construct } from 'constructs';
import { MAX_TICKETS_PER_BOOKING_LIMIT } from '@surgetix/shared/constants';
import type { AuthStack } from './auth-stack';
import type { BookingStack } from './booking-stack';
import type { SurgeTixConfig } from './config';
import { ServiceFunction } from './constructs/service-function';
import type { DataStack } from './data-stack';
import { removalPolicyFor } from './stage';

export interface ApiStackProps extends StackProps {
  config: SurgeTixConfig;
  data: DataStack;
  auth: AuthStack;
  booking: BookingStack;
}

/**
 * Public REST API. Cognito authorizer on every route except GET /events/{eventId}.
 * Stage-level throttling (rate/burst from config) protects everything behind it.
 */
export class ApiStack extends Stack {
  public readonly api: RestApi;
  public readonly functions: ServiceFunction[];

  constructor(scope: Construct, id: string, props: ApiStackProps) {
    super(scope, id, props);
    const { config, data, auth, booking } = props;
    const removalPolicy = removalPolicyFor(config);
    const cors = { CORS_ALLOW_ORIGIN: config.corsAllowOrigin };

    this.api = new RestApi(this, 'Api', {
      restApiName: `surgetix-${config.stage}-api`,
      description: 'SurgeTix flash-sale booking API',
      cloudWatchRole: false,
      deployOptions: {
        stageName: config.stage,
        throttlingRateLimit: config.apiRateLimit,
        throttlingBurstLimit: config.apiBurstLimit,
        metricsEnabled: true,
      },
      // dev: "*" (clearly marked in config/dev.json). prod: the frontend origin only.
      defaultCorsPreflightOptions: {
        allowOrigins: [
          config.corsAllowOrigin === '*' ? Cors.ALL_ORIGINS[0]! : config.corsAllowOrigin,
        ],
        allowHeaders: ['Content-Type', 'Authorization', 'Idempotency-Key'],
        allowMethods: ['GET', 'POST', 'OPTIONS'],
      },
    });

    // Every API Gateway-generated error uses the same body shape as our Lambdas.
    const corsHeader = { 'Access-Control-Allow-Origin': `'${config.corsAllowOrigin}'` };
    const errorTemplate = (code: string, message: string) => ({
      'application/json': `{"error":{"code":"${code}","message":${message}}}`,
    });
    this.api.addGatewayResponse('BadBody', {
      type: ResponseType.BAD_REQUEST_BODY,
      responseHeaders: corsHeader,
      // messageString is already a JSON-quoted string; validationErrorString is NOT JSON-safe
      // (it contains double quotes), so it is deliberately not embedded here.
      templates: errorTemplate('VALIDATION_FAILED', '$context.error.messageString'),
    });
    this.api.addGatewayResponse('Unauthorized', {
      type: ResponseType.UNAUTHORIZED,
      responseHeaders: corsHeader,
      templates: errorTemplate('UNAUTHORIZED', '$context.error.messageString'),
    });
    this.api.addGatewayResponse('Throttled', {
      type: ResponseType.THROTTLED,
      responseHeaders: corsHeader,
      templates: errorTemplate('THROTTLED', '$context.error.messageString'),
    });
    this.api.addGatewayResponse('Default4xx', {
      type: ResponseType.DEFAULT_4XX,
      responseHeaders: corsHeader,
      templates: errorTemplate('$context.error.responseType', '$context.error.messageString'),
    });
    this.api.addGatewayResponse('Default5xx', {
      type: ResponseType.DEFAULT_5XX,
      responseHeaders: corsHeader,
      templates: errorTemplate('INTERNAL_ERROR', '$context.error.messageString'),
    });

    const authorizer = new CognitoUserPoolsAuthorizer(this, 'Authorizer', {
      cognitoUserPools: [auth.userPool],
      identitySource: 'method.request.header.Authorization',
    });
    const authed: MethodOptions = {
      authorizer,
      authorizationType: AuthorizationType.COGNITO,
    };
    const bodyValidator = new RequestValidator(this, 'BodyValidator', {
      restApi: this.api,
      validateRequestBody: true,
    });

    const submitBookingModel = new Model(this, 'SubmitBookingModel', {
      restApi: this.api,
      contentType: 'application/json',
      schema: {
        type: JsonSchemaType.OBJECT,
        required: ['quantity'],
        properties: {
          quantity: {
            type: JsonSchemaType.INTEGER,
            minimum: 1,
            maximum: MAX_TICKETS_PER_BOOKING_LIMIT,
          },
        },
      },
    });
    const createEventModel = new Model(this, 'CreateEventModel', {
      restApi: this.api,
      contentType: 'application/json',
      schema: {
        type: JsonSchemaType.OBJECT,
        required: ['name', 'venue', 'startsAt', 'capacity', 'saleOpensAt'],
        properties: {
          name: { type: JsonSchemaType.STRING, minLength: 1, maxLength: 200 },
          venue: { type: JsonSchemaType.STRING, minLength: 1, maxLength: 200 },
          startsAt: { type: JsonSchemaType.STRING },
          saleOpensAt: { type: JsonSchemaType.STRING },
          capacity: { type: JsonSchemaType.INTEGER, minimum: 1 },
          maxPerBooking: {
            type: JsonSchemaType.INTEGER,
            minimum: 1,
            maximum: MAX_TICKETS_PER_BOOKING_LIMIT,
          },
        },
      },
    });

    // ---------- Functions ----------
    const submitBooking = new ServiceFunction(this, 'SubmitBooking', {
      service: 'submit-booking',
      removalPolicy,
      environment: {
        ...cors,
        EVENTS_TABLE: data.eventsTable.tableName,
        BOOKINGS_TABLE: data.bookingsTable.tableName,
        BOOKING_QUEUE_URL: booking.bookingQueue.queueUrl,
        HOLD_MINUTES: String(config.holdMinutes),
      },
    });
    data.eventsTable.grantReadData(submitBooking);
    data.bookingsTable.grantReadWriteData(submitBooking);
    booking.bookingQueue.grantSendMessages(submitBooking);

    const getBooking = new ServiceFunction(this, 'GetBooking', {
      service: 'get-booking',
      removalPolicy,
      environment: {
        ...cors,
        BOOKINGS_TABLE: data.bookingsTable.tableName,
        TICKETS_TABLE: data.ticketsTable.tableName,
        TICKETS_BUCKET: data.ticketsBucket.bucketName,
      },
    });
    data.bookingsTable.grantReadData(getBooking);
    data.ticketsTable.grantReadData(getBooking);
    data.ticketsBucket.grantRead(getBooking);

    const listMyBookings = new ServiceFunction(this, 'ListMyBookings', {
      service: 'list-my-bookings',
      removalPolicy,
      environment: { ...cors, BOOKINGS_TABLE: data.bookingsTable.tableName },
    });
    data.bookingsTable.grantReadData(listMyBookings);

    const createEvent = new ServiceFunction(this, 'CreateEvent', {
      service: 'create-event',
      removalPolicy,
      environment: { ...cors, EVENTS_TABLE: data.eventsTable.tableName },
    });
    data.eventsTable.grantWriteData(createEvent);

    const getEvent = new ServiceFunction(this, 'GetEvent', {
      service: 'get-event',
      removalPolicy,
      environment: { ...cors, EVENTS_TABLE: data.eventsTable.tableName },
    });
    data.eventsTable.grantReadData(getEvent);

    this.functions = [submitBooking, getBooking, listMyBookings, createEvent, getEvent];

    // ---------- Routes ----------
    const root = this.api.root;
    const events = root.addResource('events');
    const event = events.addResource('{eventId}');
    event.addMethod('GET', new LambdaIntegration(getEvent)); // public, no auth
    event.addResource('bookings').addMethod('POST', new LambdaIntegration(submitBooking), {
      ...authed,
      requestValidator: bodyValidator,
      requestModels: { 'application/json': submitBookingModel },
    });
    root
      .addResource('bookings')
      .addResource('{bookingId}')
      .addMethod('GET', new LambdaIntegration(getBooking), authed);
    root
      .addResource('me')
      .addResource('bookings')
      .addMethod('GET', new LambdaIntegration(listMyBookings), authed);
    root
      .addResource('admin')
      .addResource('events')
      .addMethod('POST', new LambdaIntegration(createEvent), {
        ...authed,
        requestValidator: bodyValidator,
        requestModels: { 'application/json': createEventModel },
      });

    new CfnOutput(this, 'ApiUrl', { value: this.api.url });
  }
}
