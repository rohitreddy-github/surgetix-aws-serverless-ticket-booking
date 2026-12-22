/**
 * npm run loadtest:run -- --total 500 [--ramp 10] [--hold 20] [--yes]
 *
 * --ramp/--hold set the k6 ramp-up and hold seconds (default 10 + 20, the flash-sale rush).
 * A longer hold sends the same total at a lower rate.
 *
 * 1. Safety: runs above 500 requests print the cost estimate and require --yes
 *    (spec §3.5: always run the 500-request smoke test first and confirm the big one).
 * 2. Runs k6 (loadtest/rush.js).
 * 3. Waits until the system settles (no in-flight bookings, empty queue; max 15 min).
 * 4. Runs the invariant checker and writes reports/<timestamp>-<eventId>.{json,md}.
 */
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { intArg, parseArgs } from '../scripts/lib/args';
import { applyAwsProfile } from '../scripts/lib/aws-env';
import { estimateCost } from '../scripts/lib/estimate';
import { REPO_ROOT } from '../scripts/lib/outputs';
import { OUT_DIR, TOKENS_FILE, readTokensFile, tokensAgeMinutes } from './common';

const SMOKE_TOTAL = 500;
const MAX_TOKEN_AGE_MINUTES = 45;

applyAwsProfile();
const { loadOutputs } = await import('../scripts/lib/outputs');
const { printReport, runCheck } = await import('../scripts/lib/checker');
const { waitForSettle } = await import('./settle');

const args = parseArgs();
const total = intArg(args, 'total', SMOKE_TOTAL);
const rampSeconds = intArg(args, 'ramp', 10);
const holdSeconds = intArg(args, 'hold', 20);
const cfg = readTokensFile();

if (total > SMOKE_TOTAL && !args.has('yes')) {
  const { totalUsd } = estimateCost({ totalRequests: total, capacity: cfg.capacity });
  console.log(`
A ${total}-request run is above the ${SMOKE_TOTAL}-request smoke test.
Estimated upper-bound cost: ~$${totalUsd.toFixed(2)} (details: npm run estimate -- --total ${total}).
Make sure the ${SMOKE_TOTAL}-request run passed all invariants first.
To proceed, re-run with:  npm run loadtest:run -- --total ${total} --yes
`);
  process.exit(3);
}

const age = tokensAgeMinutes();
const runMinutes = (rampSeconds + holdSeconds) / 60;
if (age > MAX_TOKEN_AGE_MINUTES || age + runMinutes > 55) {
  console.error(
    `Tokens are ${age.toFixed(0)} min old (ID tokens expire after 60). Re-run npm run loadtest:setup.`,
  );
  process.exit(1);
}

const k6 = process.env.K6_BIN ?? 'k6';
mkdirSync(OUT_DIR, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const summaryPath = join(OUT_DIR, `k6-summary-${stamp}.json`);

console.log(
  `Running k6: ${total} requests (ramp ${rampSeconds}s, hold ${holdSeconds}s) against event ${cfg.eventId} ...`,
);
const k6Run = spawnSync(k6, ['run', join(REPO_ROOT, 'loadtest', 'rush.js')], {
  stdio: 'inherit',
  env: {
    ...process.env,
    TOTAL: String(total),
    RAMP_SECONDS: String(rampSeconds),
    HOLD_SECONDS: String(holdSeconds),
    TOKENS_FILE,
    SUMMARY_PATH: summaryPath,
  },
});
if (k6Run.error) {
  console.error(`Could not start k6 (${k6Run.error.message}). Install k6 or set K6_BIN.`);
  process.exit(1);
}
const k6ThresholdsOk = k6Run.status === 0;

console.log('\nWaiting for the system to settle (max 15 minutes) ...');
const out = await loadOutputs();
const settle = await waitForSettle(out, cfg.eventId);
console.log(
  settle.settled ? `Settled after ${settle.waitedSeconds}s.` : 'NOT settled within 15 minutes.',
);

const { report, jsonPath, mdPath } = await runCheck(out, cfg.eventId, summaryPath);
printReport(report);
// Keep the raw k6 summary next to the invariant report (the final ones get committed).
const k6Copy = jsonPath.replace(/\.json$/, '.k6-summary.json');
copyFileSync(summaryPath, k6Copy);
console.log(`\nReports:\n  ${jsonPath}\n  ${mdPath}\n  ${k6Copy}`);
console.log(
  `k6 thresholds: ${k6ThresholdsOk ? 'passed' : 'FAILED'}; settle wait: ${settle.waitedSeconds}s`,
);
process.exit(report.pass && k6ThresholdsOk && settle.settled ? 0 : 1);
