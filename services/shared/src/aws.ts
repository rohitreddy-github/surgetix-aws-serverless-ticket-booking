import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { tracer } from './observability';

let docClient: DynamoDBDocumentClient | undefined;

/** Shared DynamoDB DocumentClient (created once per Lambda container, traced). */
export function ddb(): DynamoDBDocumentClient {
  if (!docClient) {
    const base = tracer.captureAWSv3Client(new DynamoDBClient({}));
    docClient = DynamoDBDocumentClient.from(base, {
      marshallOptions: { removeUndefinedValues: true },
    });
  }
  return docClient;
}

export function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable ${name}`);
  return value;
}
