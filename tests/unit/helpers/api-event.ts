import type { APIGatewayProxyEvent } from 'aws-lambda';

export function apiEvent(opts: {
  userId?: string;
  groups?: string;
  pathParameters?: Record<string, string>;
  headers?: Record<string, string>;
  body?: unknown;
}): APIGatewayProxyEvent {
  const claims: Record<string, string> = {};
  if (opts.userId) claims['cognito:username'] = opts.userId;
  if (opts.groups) claims['cognito:groups'] = opts.groups;
  return {
    body: opts.body === undefined ? null : JSON.stringify(opts.body),
    isBase64Encoded: false,
    headers: opts.headers ?? {},
    multiValueHeaders: {},
    httpMethod: 'POST',
    path: '/',
    pathParameters: opts.pathParameters ?? null,
    queryStringParameters: null,
    multiValueQueryStringParameters: null,
    stageVariables: null,
    resource: '/',
    requestContext: { authorizer: { claims } } as unknown as APIGatewayProxyEvent['requestContext'],
  };
}

export function bodyOf(res: { body: string }): Record<string, unknown> {
  return JSON.parse(res.body) as Record<string, unknown>;
}
