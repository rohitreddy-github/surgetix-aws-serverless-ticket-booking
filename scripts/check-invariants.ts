/**
 * npm run check -- --event <eventId> [--k6-summary loadtest/out/summary.json]
 *
 * Scans the Bookings, Tickets, Payments and Events tables for one event, evaluates
 * invariants I1-I5 + DLQ emptiness, prints a PASS/FAIL table and writes
 * reports/<timestamp>-<eventId>.json and .md. Exit code 1 on any FAIL.
 */
import { parseArgs } from './lib/args';
import { applyAwsProfile } from './lib/aws-env';

applyAwsProfile();
// Imported after the profile is applied so the AWS SDK clients pick it up.
const { printReport, runCheck } = await import('./lib/checker');
const { loadOutputs } = await import('./lib/outputs');

const args = parseArgs();
const eventId = args.get('event');
if (!eventId) {
  console.error('Usage: npm run check -- --event <eventId> [--k6-summary <path>]');
  process.exit(2);
}
const { report, jsonPath, mdPath } = await runCheck(
  await loadOutputs(),
  eventId,
  args.get('k6-summary'),
);
printReport(report);
console.log(`Reports written:\n  ${jsonPath}\n  ${mdPath}`);
process.exit(report.pass ? 0 : 1);
