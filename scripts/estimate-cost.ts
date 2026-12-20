/**
 * npm run estimate -- --total 10000 [--capacity 500]
 * Prints a rough upper-bound cost for one load-test run (spec §10.5).
 */
import { intArg, parseArgs } from './lib/args';
import { estimateCost } from './lib/estimate';
import { PRICES_LAST_CHECKED } from './prices';

const args = parseArgs();
const total = intArg(args, 'total', 500);
const capacity = intArg(args, 'capacity', 500);
const { lines, totalUsd } = estimateCost({ totalRequests: total, capacity });

console.log(`\nEstimated cost of a ${total}-request load test (capacity ${capacity}), ap-south-1`);
console.log(`Prices: scripts/prices.ts, last checked: ${PRICES_LAST_CHECKED}`);
console.log('Upper bound: free tier ignored, every unique request assumed to run a full saga.\n');
console.table(
  lines.map((l) => ({ item: l.item, units: `${l.units} ${l.unitLabel}`, usd: l.usd.toFixed(4) })),
);
console.log(`TOTAL (upper bound): ~$${totalUsd.toFixed(2)}\n`);
