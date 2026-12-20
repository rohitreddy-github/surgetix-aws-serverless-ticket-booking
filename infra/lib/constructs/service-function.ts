import type { RemovalPolicy } from 'aws-cdk-lib';
import { Duration } from 'aws-cdk-lib';
import { Architecture, Runtime, Tracing } from 'aws-cdk-lib/aws-lambda';
import { NodejsFunction, OutputFormat } from 'aws-cdk-lib/aws-lambda-nodejs';
import { LogGroup, RetentionDays } from 'aws-cdk-lib/aws-logs';
import type { Construct } from 'constructs';
import { join } from 'node:path';

export const REPO_ROOT = join(__dirname, '..', '..', '..');

export interface ServiceFunctionProps {
  /** Folder name under services/, e.g. "submit-booking". */
  service: string;
  environment?: Record<string, string>;
  timeout?: Duration;
  memorySize?: number;
  removalPolicy: RemovalPolicy;
}

/**
 * Every Lambda in SurgeTix: Node.js 22 on arm64 (cheaper, faster cold starts), bundled with
 * esbuild, its own explicit log group with 3-day retention (deleted on destroy), light
 * X-Ray tracing, and its own IAM role (permissions are added with grant* calls).
 */
export class ServiceFunction extends NodejsFunction {
  constructor(scope: Construct, id: string, props: ServiceFunctionProps) {
    const logGroup = new LogGroup(scope, `${id}Logs`, {
      retention: RetentionDays.THREE_DAYS,
      removalPolicy: props.removalPolicy,
    });
    super(scope, id, {
      entry: join(REPO_ROOT, 'services', props.service, 'src', 'handler.ts'),
      handler: 'handler',
      runtime: Runtime.NODEJS_22_X,
      architecture: Architecture.ARM_64,
      memorySize: props.memorySize ?? 256,
      timeout: props.timeout ?? Duration.seconds(10),
      logGroup,
      tracing: Tracing.ACTIVE,
      projectRoot: REPO_ROOT,
      depsLockFilePath: join(REPO_ROOT, 'package-lock.json'),
      bundling: {
        format: OutputFormat.CJS,
        target: 'node22',
        minify: true,
        // Keep class/function names: Step Functions matches errors by name (PaymentDeclined, ...).
        keepNames: true,
        // Bundle the AWS SDK too, so the deployed code runs exactly the versions we tested.
        externalModules: [],
      },
      environment: {
        POWERTOOLS_SERVICE_NAME: props.service,
        POWERTOOLS_LOG_LEVEL: 'INFO',
        ...props.environment,
      },
    });
  }
}
