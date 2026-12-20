import type { APIGatewayProxyEvent, APIGatewayProxyResult, Context } from 'aws-lambda';
import { ADMIN_GROUP } from './constants';
import { ErrorCode, badRequest, toErrorResponse, unauthorized } from './errors';
import { logger } from './observability';

/** CORS origin comes from config (dev: "*", clearly marked in config/dev.json). */
function corsHeaders(): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': process.env.CORS_ALLOW_ORIGIN ?? '*',
    'Access-Control-Allow-Headers': 'Content-Type,Authorization,Idempotency-Key',
  };
}

export function json(statusCode: number, body: unknown): APIGatewayProxyResult {
  return {
    statusCode,
    headers: { 'Content-Type': 'application/json', ...corsHeaders() },
    body: JSON.stringify(body),
  };
}

/** Case-insensitive header lookup (API Gateway preserves the client's casing). */
export function getHeader(
  event: Pick<APIGatewayProxyEvent, 'headers'>,
  name: string,
): string | undefined {
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(event.headers ?? {})) {
    if (key.toLowerCase() === wanted && value !== undefined) return value;
  }
  return undefined;
}

export function parseJsonBody(
  event: Pick<APIGatewayProxyEvent, 'body' | 'isBase64Encoded'>,
): unknown {
  if (!event.body) throw badRequest(ErrorCode.BAD_REQUEST, 'Request body is required');
  const text = event.isBase64Encoded
    ? Buffer.from(event.body, 'base64').toString('utf8')
    : event.body;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw badRequest(ErrorCode.BAD_REQUEST, 'Request body must be valid JSON');
  }
}

export interface Caller {
  /** Stable user id = Cognito username (ADR-006 explains why not `sub`). */
  userId: string;
  groups: string[];
}

/** Parse the `cognito:groups` claim; REST API authorizers pass it as a string like "a,b" or "[a b]". */
export function parseGroupsClaim(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.map(String);
  if (typeof raw !== 'string' || raw.trim() === '') return [];
  return raw
    .replace(/^\[|\]$/g, '')
    .split(/[\s,]+/)
    .map((g) => g.trim())
    .filter(Boolean);
}

/** Read the caller identity from the Cognito authorizer claims (already validated by API Gateway). */
export function getCaller(event: Pick<APIGatewayProxyEvent, 'requestContext'>): Caller {
  const claims = (event.requestContext?.authorizer?.claims ?? {}) as Record<string, unknown>;
  const userId = claims['cognito:username'];
  if (typeof userId !== 'string' || userId === '') {
    throw unauthorized('Missing caller identity');
  }
  return { userId, groups: parseGroupsClaim(claims['cognito:groups']) };
}

export function isAdmin(caller: Caller): boolean {
  return caller.groups.includes(ADMIN_GROUP);
}

export type ApiHandler = (
  event: APIGatewayProxyEvent,
  context?: Context,
) => Promise<APIGatewayProxyResult>;

/** Reset per-invocation log keys and attach the Lambda context (request id, cold start). */
export function startInvocation(context?: Context): void {
  logger.resetKeys();
  if (context) logger.addContext(context);
}

/** Wrap a handler so every thrown error becomes the standard `{ error: { code, message } }` body. */
export function withApiErrors(fn: ApiHandler): ApiHandler {
  return async (event, context) => {
    startInvocation(context);
    try {
      return await fn(event, context);
    } catch (err) {
      const { statusCode, body } = toErrorResponse(err);
      if (statusCode >= 500) logger.error('Unhandled error', { error: err as Error });
      else logger.info('Request rejected', { statusCode, code: body.error.code });
      return json(statusCode, body);
    }
  };
}
