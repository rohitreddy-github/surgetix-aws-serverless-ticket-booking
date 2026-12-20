/**
 * npm run loadtest:teardown
 * Deletes every Cognito user whose username starts with "loadtest-" and the token file.
 */
import {
  ListUsersCommand,
  CognitoIdentityProviderClient,
} from '@aws-sdk/client-cognito-identity-provider';
import { existsSync, rmSync } from 'node:fs';
import { mapWithConcurrency } from '@surgetix/shared';
import { applyAwsProfile } from '../scripts/lib/aws-env';
import { LOADTEST_PREFIX, TOKENS_FILE } from './common';

applyAwsProfile();
const { deleteUser } = await import('../scripts/lib/cognito-users');
const { loadOutputs } = await import('../scripts/lib/outputs');

const out = await loadOutputs();
const cognito = new CognitoIdentityProviderClient({});

const usernames: string[] = [];
let PaginationToken: string | undefined;
do {
  const res = await cognito.send(
    new ListUsersCommand({
      UserPoolId: out.userPoolId,
      Filter: `username ^= "${LOADTEST_PREFIX}"`,
      PaginationToken,
    }),
  );
  usernames.push(...(res.Users ?? []).map((u) => u.Username!).filter(Boolean));
  PaginationToken = res.PaginationToken;
} while (PaginationToken);

await mapWithConcurrency(usernames, 5, (u) => deleteUser(out.userPoolId, u));
console.log(`Deleted ${usernames.length} load-test users.`);

if (existsSync(TOKENS_FILE)) {
  rmSync(TOKENS_FILE);
  console.log(`Deleted ${TOKENS_FILE}.`);
}
