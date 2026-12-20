/**
 * npm run loadtest:setup -- --users 200 --capacity 500
 *
 * 1. Creates N Cognito users loadtest-0001... with random passwords (kept in memory only),
 *    logs each one in and saves the ID tokens to the git-ignored loadtest/.tokens.json.
 * 2. Creates an event with the given capacity, maxPerBooking 4, sale open now.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { ADMIN_GROUP, mapWithConcurrency } from '@surgetix/shared';
import { intArg, parseArgs } from '../scripts/lib/args';
import { applyAwsProfile } from '../scripts/lib/aws-env';
import { LOADTEST_ADMIN, OUT_DIR, TOKENS_FILE, loadtestUsername, type TokensFile } from './common';

applyAwsProfile();
const { SurgeTixApi } = await import('../scripts/lib/api-client');
const { createUser, deleteUser, generatePassword, login } =
  await import('../scripts/lib/cognito-users');
const { loadOutputs } = await import('../scripts/lib/outputs');

const args = parseArgs();
const userCount = intArg(args, 'users', 200);
const capacity = intArg(args, 'capacity', 500);
const out = await loadOutputs();
const api = new SurgeTixApi(out.apiUrl);

console.log(`Creating admin + ${userCount} load-test users in ${out.userPoolId} ...`);
// Recreate the admin each run so its password only ever lives in this process.
await deleteUser(out.userPoolId, LOADTEST_ADMIN);
const adminPassword = generatePassword();
await createUser(out.userPoolId, LOADTEST_ADMIN, adminPassword, { groups: [ADMIN_GROUP] });
const adminToken = await login(out.userPoolClientId, LOADTEST_ADMIN, adminPassword);

const usernames = Array.from({ length: userCount }, (_, i) => loadtestUsername(i + 1));
// Modest concurrency: Cognito admin APIs have low per-second quotas.
const tokens = await mapWithConcurrency(usernames, 5, async (username, i) => {
  await deleteUser(out.userPoolId, username); // idempotent re-runs
  const password = generatePassword();
  await createUser(out.userPoolId, username, password);
  const token = await login(out.userPoolClientId, username, password);
  if ((i + 1) % 25 === 0) console.log(`  ${i + 1}/${userCount} users ready`);
  return token;
});

const now = Date.now();
const created = await api.createEvent(adminToken, {
  name: `Load test ${new Date(now).toISOString()}`,
  venue: 'k6 Arena',
  startsAt: new Date(now + 30 * 24 * 3600_000).toISOString(),
  saleOpensAt: new Date(now - 60_000).toISOString(),
  capacity,
  maxPerBooking: 4,
});
if (created.status !== 201) {
  throw new Error(`Event creation failed: HTTP ${created.status} ${JSON.stringify(created.body)}`);
}
const eventId = String(created.body.eventId);

const file: TokensFile = {
  apiUrl: out.apiUrl,
  eventId,
  capacity,
  createdAt: new Date().toISOString(),
  usernames,
  tokens,
};
mkdirSync(OUT_DIR, { recursive: true });
writeFileSync(TOKENS_FILE, JSON.stringify(file));
console.log(`\nEvent ${eventId} created (capacity ${capacity}).`);
console.log(
  `Tokens for ${tokens.length} users written to ${TOKENS_FILE} (git-ignored, valid ~1 hour).`,
);
console.log('Next: npm run loadtest:run -- --total 500');
