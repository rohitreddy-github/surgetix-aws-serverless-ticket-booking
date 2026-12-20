import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { buildApp } from '../../../infra/bin/app';

let cached: App | undefined;

/** Synthesize the whole CDK app once per test file, WITHOUT esbuild bundling (fast). */
export function synthApp(): App {
  cached ??= buildApp(new App({ context: { 'aws:cdk:bundling-stacks': [] } }));
  return cached;
}

export function templateFor(stackName: string): Template {
  const app = synthApp();
  const stack = app.node.findChild(stackName);
  return Template.fromStack(stack as never);
}

/** Collapse an Fn::Join DefinitionString into plain JSON, replacing CFN tokens with "TOKEN". */
export function resolveJoin(value: unknown): string {
  if (typeof value === 'string') return value;
  const join = (value as { 'Fn::Join'?: [string, unknown[]] })['Fn::Join'];
  if (!join) return 'TOKEN';
  return join[1].map((part) => (typeof part === 'string' ? part : 'TOKEN')).join(join[0]);
}

export interface AslState {
  Type: string;
  Next?: string;
  End?: boolean;
  Arguments?: unknown;
  Assign?: Record<string, unknown>;
  Output?: unknown;
  Resource?: string;
  Retry?: {
    ErrorEquals: string[];
    MaxAttempts?: number;
    IntervalSeconds?: number;
    BackoffRate?: number;
  }[];
  Catch?: {
    ErrorEquals: string[];
    Next: string;
    Assign?: Record<string, unknown>;
    Output?: unknown;
  }[];
  Choices?: { Condition: string; Next: string; Assign?: Record<string, unknown> }[];
  Default?: string;
  Seconds?: unknown;
  Error?: string;
  Cause?: string;
}

export interface AslDefinition {
  StartAt: string;
  States: Record<string, AslState>;
  TimeoutSeconds?: number;
  QueryLanguage?: string;
}

/** The BookingSaga's Amazon States Language definition as synthesized by CDK. */
export function sagaDefinition(): AslDefinition {
  const template = templateFor('SurgeTix-dev-Booking');
  const machines = template.findResources('AWS::StepFunctions::StateMachine');
  const [machine] = Object.values(machines) as { Properties: { DefinitionString: unknown } }[];
  if (!machine) throw new Error('State machine not found');
  return JSON.parse(resolveJoin(machine.Properties.DefinitionString)) as AslDefinition;
}
