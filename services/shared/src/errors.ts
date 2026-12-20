import { ZodError } from 'zod';

export const ErrorCode = {
  BAD_REQUEST: 'BAD_REQUEST',
  VALIDATION_FAILED: 'VALIDATION_FAILED',
  MISSING_IDEMPOTENCY_KEY: 'MISSING_IDEMPOTENCY_KEY',
  IDEMPOTENCY_KEY_REUSED: 'IDEMPOTENCY_KEY_REUSED',
  INVALID_QUANTITY: 'INVALID_QUANTITY',
  UNAUTHORIZED: 'UNAUTHORIZED',
  FORBIDDEN: 'FORBIDDEN',
  NOT_FOUND: 'NOT_FOUND',
  EVENT_NOT_FOUND: 'EVENT_NOT_FOUND',
  BOOKING_NOT_FOUND: 'BOOKING_NOT_FOUND',
  SALE_NOT_OPEN: 'SALE_NOT_OPEN',
  SOLD_OUT: 'SOLD_OUT',
  SERVICE_UNAVAILABLE: 'SERVICE_UNAVAILABLE',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
} as const;
export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];

export interface ErrorBody {
  error: { code: ErrorCode; message: string; details?: unknown };
}

/** An error that maps directly onto an HTTP response. */
export class HttpError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: ErrorCode,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

export const badRequest = (code: ErrorCode, message: string, details?: unknown): HttpError =>
  new HttpError(400, code, message, details);
export const notFound = (code: ErrorCode, message: string): HttpError =>
  new HttpError(404, code, message);
export const conflict = (code: ErrorCode, message: string): HttpError =>
  new HttpError(409, code, message);
export const forbidden = (message: string): HttpError =>
  new HttpError(403, ErrorCode.FORBIDDEN, message);
export const unauthorized = (message: string): HttpError =>
  new HttpError(401, ErrorCode.UNAUTHORIZED, message);

/** Map any thrown value to a status code + the standard error body. Never leaks internals. */
export function toErrorResponse(err: unknown): { statusCode: number; body: ErrorBody } {
  if (err instanceof HttpError) {
    const error: ErrorBody['error'] = { code: err.code, message: err.message };
    if (err.details !== undefined) error.details = err.details;
    return { statusCode: err.statusCode, body: { error } };
  }
  if (err instanceof ZodError) {
    return {
      statusCode: 400,
      body: {
        error: {
          code: ErrorCode.VALIDATION_FAILED,
          message: 'Request validation failed',
          details: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
        },
      },
    };
  }
  return {
    statusCode: 500,
    body: { error: { code: ErrorCode.INTERNAL_ERROR, message: 'Internal server error' } },
  };
}

/** True if the AWS SDK error is a failed ConditionExpression. */
export function isConditionalCheckFailed(err: unknown): boolean {
  return err instanceof Error && err.name === 'ConditionalCheckFailedException';
}

/** True if the AWS SDK error is a cancelled TransactWriteItems. */
export function isTransactionCanceled(err: unknown): boolean {
  return err instanceof Error && err.name === 'TransactionCanceledException';
}
