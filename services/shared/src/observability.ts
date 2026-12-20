import { Logger } from '@aws-lambda-powertools/logger';
import { Tracer } from '@aws-lambda-powertools/tracer';

/**
 * Minimal observability (spec §11): structured JSON logs + light X-Ray tracing.
 * Service name comes from POWERTOOLS_SERVICE_NAME, set per function in CDK.
 */
export const logger = new Logger();
export const tracer = new Tracer({ enabled: process.env.POWERTOOLS_TRACE_ENABLED !== 'false' });
