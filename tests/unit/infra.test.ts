import { Match } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { synthApp, templateFor } from './helpers/synth';

const STACKS = [
  'SurgeTix-dev-Guardrails',
  'SurgeTix-dev-Auth',
  'SurgeTix-dev-Data',
  'SurgeTix-dev-Booking',
  'SurgeTix-dev-Api',
  'SurgeTix-dev-Monitoring',
  'SurgeTix-Cicd',
  'SurgeTix-CiTestAccess-dev',
];

type Resources = Record<string, { Type: string; Properties?: Record<string, unknown> }>;
const resourcesOf = (stack: string): Resources =>
  templateFor(stack).toJSON().Resources as Resources;

describe('cost & safety guardrails (spec §3)', () => {
  it('synthesizes all stacks', () => {
    const names = synthApp().node.children.map((c) => c.node.id);
    expect(names).toEqual(expect.arrayContaining(STACKS));
  });

  it('creates NO expensive services: no NAT/VPC, RDS, OpenSearch, WAF, provisioned concurrency', () => {
    const forbidden = [
      'AWS::EC2::NatGateway',
      'AWS::EC2::VPC',
      'AWS::RDS::DBInstance',
      'AWS::RDS::DBCluster',
      'AWS::OpenSearchService::Domain',
      'AWS::WAFv2::WebACL',
    ];
    for (const stack of STACKS) {
      for (const r of Object.values(resourcesOf(stack))) {
        expect(forbidden).not.toContain(r.Type);
        if (r.Type === 'AWS::Lambda::Function') {
          expect(r.Properties?.VpcConfig).toBeUndefined();
        }
        if (r.Type === 'AWS::Lambda::Alias' || r.Type === 'AWS::Lambda::Version') {
          expect(r.Properties?.ProvisionedConcurrencyConfig).toBeUndefined();
        }
      }
    }
  });

  it('budget: $10/month with alerts at 50/80/100 % actual and 100 % forecast', () => {
    const t = templateFor('SurgeTix-dev-Guardrails');
    t.hasResourceProperties('AWS::Budgets::Budget', {
      Budget: Match.objectLike({ BudgetLimit: { Amount: 10, Unit: 'USD' }, TimeUnit: 'MONTHLY' }),
      NotificationsWithSubscribers: [
        Match.objectLike({
          Notification: Match.objectLike({ Threshold: 50, NotificationType: 'ACTUAL' }),
        }),
        Match.objectLike({
          Notification: Match.objectLike({ Threshold: 80, NotificationType: 'ACTUAL' }),
        }),
        Match.objectLike({
          Notification: Match.objectLike({ Threshold: 100, NotificationType: 'ACTUAL' }),
        }),
        Match.objectLike({
          Notification: Match.objectLike({ Threshold: 100, NotificationType: 'FORECASTED' }),
        }),
      ],
    });
  });

  it('every stateful dev resource is destroyable; buckets auto-delete objects', () => {
    for (const stack of ['SurgeTix-dev-Data', 'SurgeTix-dev-Auth', 'SurgeTix-dev-Booking']) {
      const raw = templateFor(stack).toJSON().Resources as Record<
        string,
        { Type: string; DeletionPolicy?: string }
      >;
      for (const r of Object.values(raw)) {
        if (
          [
            'AWS::DynamoDB::Table',
            'AWS::S3::Bucket',
            'AWS::Cognito::UserPool',
            'AWS::SQS::Queue',
            'AWS::Logs::LogGroup',
          ].includes(r.Type)
        ) {
          expect(r.DeletionPolicy, `${stack} ${r.Type}`).toBe('Delete');
        }
      }
    }
    templateFor('SurgeTix-dev-Data').hasResource('Custom::S3AutoDeleteObjects', {});
  });

  it('log retention is 3 days everywhere', () => {
    for (const stack of STACKS) {
      for (const r of Object.values(resourcesOf(stack))) {
        if (r.Type === 'AWS::Logs::LogGroup') expect(r.Properties?.RetentionInDays).toBe(3);
      }
    }
  });

  it('DynamoDB is on-demand with PITR off in dev', () => {
    const tables = Object.values(resourcesOf('SurgeTix-dev-Data')).filter(
      (r) => r.Type === 'AWS::DynamoDB::Table',
    );
    expect(tables).toHaveLength(4);
    for (const t of tables) {
      expect(t.Properties?.BillingMode).toBe('PAY_PER_REQUEST');
      expect(t.Properties?.PointInTimeRecoverySpecification).toEqual({
        PointInTimeRecoveryEnabled: false,
      });
    }
  });

  it('every Lambda is Node.js 22 on arm64 with X-Ray', () => {
    for (const stack of ['SurgeTix-dev-Booking', 'SurgeTix-dev-Api']) {
      const fns = Object.values(resourcesOf(stack)).filter(
        (r) =>
          r.Type === 'AWS::Lambda::Function' &&
          r.Properties?.Runtime !== undefined &&
          String(r.Properties.Handler) === 'index.handler',
      );
      expect(fns.length).toBeGreaterThan(0);
      for (const fn of fns) {
        expect(fn.Properties?.Runtime).toBe('nodejs22.x');
        expect(fn.Properties?.Architectures).toEqual(['arm64']);
        expect(fn.Properties?.TracingConfig).toEqual({ Mode: 'Active' });
      }
    }
  });
});

describe('security (spec §9)', () => {
  it('tickets bucket: public access blocked, SSE-S3, TLS enforced, 30-day expiry', () => {
    const t = templateFor('SurgeTix-dev-Data');
    t.hasResourceProperties('AWS::S3::Bucket', {
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      },
      BucketEncryption: {
        ServerSideEncryptionConfiguration: [
          { ServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' } },
        ],
      },
      LifecycleConfiguration: {
        Rules: [Match.objectLike({ ExpirationInDays: 30, Status: 'Enabled' })],
      },
    });
    t.hasResourceProperties('AWS::S3::BucketPolicy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Effect: 'Deny',
            Condition: { Bool: { 'aws:SecureTransport': 'false' } },
          }),
        ]),
      },
    });
  });

  it('Cognito authorizer on every route except GET /events/{eventId}', () => {
    const methods = Object.values(resourcesOf('SurgeTix-dev-Api')).filter(
      (r) => r.Type === 'AWS::ApiGateway::Method' && r.Properties?.HttpMethod !== 'OPTIONS',
    );
    expect(methods).toHaveLength(5);
    const open = methods.filter((m) => m.Properties?.AuthorizationType === 'NONE');
    expect(open).toHaveLength(1);
    expect(open[0]!.Properties?.HttpMethod).toBe('GET');
    for (const m of methods.filter((x) => x !== open[0])) {
      expect(m.Properties?.AuthorizationType).toBe('COGNITO_USER_POOLS');
    }
  });

  it('every API Gateway error response renders the standard JSON error body', () => {
    const responses = Object.values(resourcesOf('SurgeTix-dev-Api')).filter(
      (r) => r.Type === 'AWS::ApiGateway::GatewayResponse',
    );
    expect(responses.length).toBeGreaterThanOrEqual(5);
    for (const r of responses) {
      const template = (r.Properties?.ResponseTemplates as Record<string, string>)[
        'application/json'
      ]!;
      // Substitute the VTL variables the way API Gateway does ($context.error.messageString is pre-quoted).
      const rendered = template
        .replace(/\$context\.error\.messageString/g, '"Some message with \\"quotes\\""')
        .replace(/\$context\.error\.responseType/g, 'ACCESS_DENIED');
      const body = JSON.parse(rendered) as { error: { code: string; message: string } };
      expect(typeof body.error.code).toBe('string');
      expect(typeof body.error.message).toBe('string');
    }
  });

  it('API stage throttling uses the configured rate/burst', () => {
    templateFor('SurgeTix-dev-Api').hasResourceProperties('AWS::ApiGateway::Stage', {
      MethodSettings: Match.arrayWith([
        Match.objectLike({ ThrottlingRateLimit: 1000, ThrottlingBurstLimit: 2000 }),
      ]),
    });
  });

  it('Cognito: min 8 char passwords, self sign-up, admins group', () => {
    const t = templateFor('SurgeTix-dev-Auth');
    t.hasResourceProperties('AWS::Cognito::UserPool', {
      Policies: { PasswordPolicy: Match.objectLike({ MinimumLength: 8 }) },
      AdminCreateUserConfig: { AllowAdminCreateUserOnly: false },
    });
    t.hasResourceProperties('AWS::Cognito::UserPoolGroup', { GroupName: 'admins' });
  });

  // Actions AWS only supports with Resource "*" (documented in docs/decisions.md, ADR-009):
  //  - xray:PutTraceSegments/PutTelemetryRecords (Lambda + Step Functions tracing)
  //  - logs:*LogDelivery / *ResourcePolicy / DescribeLogGroups (Step Functions log delivery)
  const STAR_ONLY =
    /^(xray:|logs:(Create|Get|Update|Delete|List)LogDeliver|logs:(Put|Describe)ResourcePolic|logs:DescribeLogGroups)/;

  it('IAM: no wildcard resources except actions that AWS only supports with "*"', () => {
    for (const stack of STACKS) {
      for (const [id, r] of Object.entries(resourcesOf(stack))) {
        if (r.Type !== 'AWS::IAM::Policy' && r.Type !== 'AWS::IAM::Role') continue;
        const docs = [
          (r.Properties?.PolicyDocument as { Statement: unknown[] } | undefined)?.Statement ?? [],
          ...(
            (r.Properties?.Policies as
              { PolicyDocument: { Statement: unknown[] } }[] | undefined) ?? []
          ).map((p) => p.PolicyDocument.Statement),
        ].flat() as { Action: string | string[]; Resource: unknown }[];
        for (const s of docs) {
          const resources = Array.isArray(s.Resource) ? s.Resource : [s.Resource];
          for (const res of resources) {
            if (res === '*') {
              const actions = Array.isArray(s.Action) ? s.Action : [s.Action];
              expect(
                actions.every((a) => STAR_ONLY.test(a)),
                `${stack}/${id} ${actions.join(',')}`,
              ).toBe(true);
            }
          }
        }
      }
    }
  });

  it('GitHub OIDC: only main of the configured repo may assume the deploy role, which may only assume cdk-* roles', () => {
    const t = templateFor('SurgeTix-Cicd');
    t.hasResourceProperties('AWS::IAM::Role', {
      RoleName: 'surgetix-github-deploy',
      AssumeRolePolicyDocument: {
        Statement: [
          Match.objectLike({
            Action: 'sts:AssumeRoleWithWebIdentity',
            Condition: {
              StringEquals: {
                'token.actions.githubusercontent.com:aud': 'sts.amazonaws.com',
                'token.actions.githubusercontent.com:sub':
                  'repo:rohitreddy-github@178769623/surgetix-aws-serverless-ticket-booking@1506024073:ref:refs/heads/main',
              },
            },
          }),
        ],
      },
    });
    t.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: {
        Statement: [
          Match.objectLike({
            Action: ['sts:AssumeRole', 'sts:TagSession'],
            Resource: Match.objectLike({
              'Fn::Join': Match.arrayWith([Match.arrayWith([':role/cdk-*'])]),
            }),
          }),
        ],
      },
    });
    t.resourceCountIs('AWS::IAM::OIDCProvider', 1);
  });
});

describe('booking pipeline wiring', () => {
  it('SQS queue: 60 s visibility, 1 day retention, DLQ after 3 receives', () => {
    templateFor('SurgeTix-dev-Booking').hasResourceProperties('AWS::SQS::Queue', {
      QueueName: 'surgetix-dev-booking-requests',
      VisibilityTimeout: 60,
      MessageRetentionPeriod: 86400,
      RedrivePolicy: Match.objectLike({ maxReceiveCount: 3 }),
    });
  });

  it('Pipe: SQS -> Step Functions, batch size 1, FIRE_AND_FORGET, raw records (no template)', () => {
    const template = templateFor('SurgeTix-dev-Booking');
    template.hasResourceProperties('AWS::Pipes::Pipe', {
      SourceParameters: { SqsQueueParameters: { BatchSize: 1 } },
      TargetParameters: {
        StepFunctionStateMachineParameters: { InvocationType: 'FIRE_AND_FORGET' },
      },
    });
    // A '<$.body>' input template produced non-JSON input in real AWS; the saga parses
    // the raw SQS record itself (see saga.test.ts, "accepts the EventBridge Pipes shapes").
    const pipes = Object.values(template.findResources('AWS::Pipes::Pipe'));
    for (const pipe of pipes) {
      expect(pipe.Properties.TargetParameters.InputTemplate).toBeUndefined();
    }
  });

  it('Standard workflow with X-Ray and ERROR-only logging', () => {
    templateFor('SurgeTix-dev-Booking').hasResourceProperties('AWS::StepFunctions::StateMachine', {
      StateMachineType: 'STANDARD',
      TracingConfiguration: { Enabled: true },
      LoggingConfiguration: Match.objectLike({ Level: 'ERROR', IncludeExecutionData: false }),
    });
  });

  it('EventBridge rules route the three domain events, each with a DLQ and 2 retries', () => {
    const t = templateFor('SurgeTix-dev-Booking');
    for (const detailType of ['BookingConfirmed', 'TicketsIssued', 'BookingFailed']) {
      t.hasResourceProperties('AWS::Events::Rule', {
        EventPattern: { source: ['surgetix.booking'], 'detail-type': [detailType] },
        Targets: [
          Match.objectLike({
            RetryPolicy: Match.objectLike({ MaximumRetryAttempts: 2 }),
            DeadLetterConfig: Match.anyValue(),
          }),
        ],
      });
    }
  });

  it('hold sweeper runs every 5 minutes via EventBridge Scheduler', () => {
    templateFor('SurgeTix-dev-Booking').hasResourceProperties('AWS::Scheduler::Schedule', {
      ScheduleExpression: 'rate(5 minutes)',
    });
  });

  it('monitoring: one dashboard and exactly two alarms', () => {
    const t = templateFor('SurgeTix-dev-Monitoring');
    t.resourceCountIs('AWS::CloudWatch::Dashboard', 1);
    t.resourceCountIs('AWS::CloudWatch::Alarm', 2);
  });
});
